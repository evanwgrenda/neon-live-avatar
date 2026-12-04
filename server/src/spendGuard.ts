import crypto from 'node:crypto';
import type { SpendGuardSnapshot } from '../../shared/protocol.js';
import { getGcpAccessToken, type AccessTokenProvider } from './gcpAuth.js';

export interface DailySpendGuardOptions {
  gcpProjectId: string;
  firestoreEnabled: boolean;
  killSwitchEnabled: boolean;
  dailySessionCap: number;
  dailyAnamSessionCap: number;
  dailyPerIpSessionCap: number;
  maxSessionDurationSec: number;
  sessionIdleTimeoutSec: number;
  tokenProvider?: AccessTokenProvider;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
}

export type SpendGuardDecision =
  | { allowed: true }
  | {
      allowed: false;
      statusCode: number;
      code:
        | 'KILL_SWITCH_ACTIVE'
        | 'DAILY_SESSION_CAP_REACHED'
        | 'ANAM_DAILY_CAP_REACHED'
        | 'IP_DAILY_CAP_REACHED';
      message: string;
      fallbackToLocalWebgl?: boolean;
    };

const FIRESTORE_COLLECTION = 'neon_avatar_usage';
const FIRESTORE_SYNC_TTL_MS = 30_000;
const FIRESTORE_TIMEOUT_MS = 2_500;

function utcDateKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function hashClientIp(clientIp: string): string {
  const normalized = (clientIp || 'unknown').trim().toLowerCase();
  return crypto.createHash('sha256').update(`neon-avatar:${normalized}`).digest('hex').slice(0, 16);
}

interface FirestoreDocFields {
  totalSessions?: { integerValue?: string };
  anamTokens?: { integerValue?: string };
  ipSessions?: { mapValue?: { fields?: Record<string, { integerValue?: string }> } };
  ipAnamTokens?: { mapValue?: { fields?: Record<string, { integerValue?: string }> } };
}

function parseIntField(field?: { integerValue?: string }): number {
  const n = Number.parseInt(field?.integerValue ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Enforces hard daily session caps (total live sessions, Anam WebRTC token mints,
 * per-IP daily quota, and emergency kill switch) with optional Firestore REST
 * persistence so Cloud Run scale-to-zero restarts and multi-instance replicas share
 * a single daily counter without any extra npm dependencies.
 */
export class DailySpendGuard {
  private readonly gcpProjectId: string;
  private readonly firestoreEnabled: boolean;
  private readonly killSwitchEnabled: boolean;
  private readonly dailySessionCap: number;
  private readonly dailyAnamSessionCap: number;
  private readonly dailyPerIpSessionCap: number;
  private readonly maxSessionDurationSec: number;
  private readonly sessionIdleTimeoutSec: number;
  private readonly tokenProvider: AccessTokenProvider;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;

  private activeDateUtc: string;
  private totalSessionsToday = 0;
  private anamTokensToday = 0;
  private readonly ipSessionsToday = new Map<string, number>();
  private readonly ipAnamTokensToday = new Map<string, number>();
  private lastFirestoreSyncAt = 0;
  private firestoreSynced = false;

  constructor(options: DailySpendGuardOptions) {
    this.gcpProjectId = options.gcpProjectId.trim();
    this.firestoreEnabled = Boolean(options.firestoreEnabled && this.gcpProjectId);
    this.killSwitchEnabled = options.killSwitchEnabled;
    this.dailySessionCap = Math.max(0, Math.floor(options.dailySessionCap));
    this.dailyAnamSessionCap = Math.max(0, Math.floor(options.dailyAnamSessionCap));
    this.dailyPerIpSessionCap = Math.max(0, Math.floor(options.dailyPerIpSessionCap));
    this.maxSessionDurationSec = Math.max(0, Math.floor(options.maxSessionDurationSec));
    this.sessionIdleTimeoutSec = Math.max(0, Math.floor(options.sessionIdleTimeoutSec));
    this.fetchFn = options.fetchFn ?? fetch;
    this.tokenProvider = options.tokenProvider ?? (() => getGcpAccessToken(this.fetchFn));
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.activeDateUtc = utcDateKey(this.nowFn());
  }

  private rollDateIfNeeded(): void {
    const today = utcDateKey(this.nowFn());
    if (today !== this.activeDateUtc) {
      this.activeDateUtc = today;
      this.totalSessionsToday = 0;
      this.anamTokensToday = 0;
      this.ipSessionsToday.clear();
      this.ipAnamTokensToday.clear();
      this.lastFirestoreSyncAt = 0;
    }
  }

  private firestoreDocPath(dateKey: string): string {
    return `projects/${this.gcpProjectId}/databases/(default)/documents/${FIRESTORE_COLLECTION}/${dateKey}`;
  }

  /**
   * Hydrates today's UTC usage counters from Firestore `(default)` so scale-to-zero
   * restarts or multiple replicas cannot reset or bypass daily spend caps.
   */
  async syncFromFirestore(force = false): Promise<boolean> {
    this.rollDateIfNeeded();
    if (!this.firestoreEnabled) return false;
    const now = this.nowFn();
    if (!force && now - this.lastFirestoreSyncAt < FIRESTORE_SYNC_TTL_MS) {
      return this.firestoreSynced;
    }
    this.lastFirestoreSyncAt = now;

    try {
      const token = await this.tokenProvider();
      if (!token) return false;

      const url = `https://firestore.googleapis.com/v1/${this.firestoreDocPath(this.activeDateUtc)}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FIRESTORE_TIMEOUT_MS);
      let res: Response;
      try {
        res = await this.fetchFn(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      if (res.status === 404) {
        this.firestoreSynced = true;
        return true;
      }
      if (!res.ok) {
        return false;
      }

      const json = (await res.json()) as { fields?: FirestoreDocFields };
      const fields = json.fields ?? {};
      this.totalSessionsToday = Math.max(
        this.totalSessionsToday,
        parseIntField(fields.totalSessions)
      );
      this.anamTokensToday = Math.max(
        this.anamTokensToday,
        parseIntField(fields.anamTokens)
      );

      const remoteIpSessions = fields.ipSessions?.mapValue?.fields ?? {};
      for (const [ipHash, val] of Object.entries(remoteIpSessions)) {
        const count = parseIntField(val);
        this.ipSessionsToday.set(ipHash, Math.max(this.ipSessionsToday.get(ipHash) ?? 0, count));
      }

      const remoteIpAnam = fields.ipAnamTokens?.mapValue?.fields ?? {};
      for (const [ipHash, val] of Object.entries(remoteIpAnam)) {
        const count = parseIntField(val);
        this.ipAnamTokensToday.set(ipHash, Math.max(this.ipAnamTokensToday.get(ipHash) ?? 0, count));
      }

      this.firestoreSynced = true;
      return true;
    } catch {
      return false;
    }
  }

  private async incrementFirestoreCounters(
    dateKey: string,
    totalField: 'totalSessions' | 'anamTokens',
    ipMapField: 'ipSessions' | 'ipAnamTokens',
    ipHash: string
  ): Promise<void> {
    if (!this.firestoreEnabled) return;
    try {
      const token = await this.tokenProvider();
      if (!token) return;

      const docPath = this.firestoreDocPath(dateKey);
      const url = `https://firestore.googleapis.com/v1/projects/${this.gcpProjectId}/databases/(default)/documents:commit`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FIRESTORE_TIMEOUT_MS);
      try {
        await this.fetchFn(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            writes: [
              {
                transform: {
                  document: docPath,
                  fieldTransforms: [
                    { fieldPath: totalField, increment: { integerValue: '1' } },
                    { fieldPath: `${ipMapField}.\`${ipHash}\``, increment: { integerValue: '1' } },
                    { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
                  ],
                },
              },
            ],
          }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Never block or crash live requests if Firestore write is transiently unavailable
    }
  }

  async checkAndConsumeAnamToken(clientIp: string): Promise<SpendGuardDecision> {
    this.rollDateIfNeeded();
    if (this.killSwitchEnabled) {
      return {
        allowed: false,
        statusCode: 503,
        code: 'KILL_SWITCH_ACTIVE',
        message: 'Evan’s live avatar is temporarily paused right now — please check back soon.',
      };
    }

    await this.syncFromFirestore(false);

    if (this.dailySessionCap > 0 && this.totalSessionsToday >= this.dailySessionCap) {
      return {
        allowed: false,
        statusCode: 429,
        code: 'DAILY_SESSION_CAP_REACHED',
        message: `Today’s live demo limit (${this.dailySessionCap} sessions/day) has been reached — it resets automatically at midnight UTC.`,
      };
    }

    const ipHash = hashClientIp(clientIp);
    const ipAnamCount = this.ipAnamTokensToday.get(ipHash) ?? 0;
    if (this.dailyPerIpSessionCap > 0 && ipAnamCount >= this.dailyPerIpSessionCap) {
      return {
        allowed: false,
        statusCode: 429,
        code: 'IP_DAILY_CAP_REACHED',
        message: `You’ve reached today’s per-visitor avatar limit (${this.dailyPerIpSessionCap} sessions/day) — resets at midnight UTC.`,
      };
    }

    if (this.dailyAnamSessionCap > 0 && this.anamTokensToday >= this.dailyAnamSessionCap) {
      return {
        allowed: false,
        statusCode: 429,
        code: 'ANAM_DAILY_CAP_REACHED',
        message: `Today’s photorealistic WebRTC video quota (${this.dailyAnamSessionCap}/day) has been reached — switching to Local WebGL2 talking-head mode.`,
        fallbackToLocalWebgl: true,
      };
    }

    this.anamTokensToday += 1;
    this.ipAnamTokensToday.set(ipHash, ipAnamCount + 1);
    void this.incrementFirestoreCounters(this.activeDateUtc, 'anamTokens', 'ipAnamTokens', ipHash);
    return { allowed: true };
  }

  async checkAndConsumeLiveSession(clientIp: string): Promise<SpendGuardDecision> {
    this.rollDateIfNeeded();
    if (this.killSwitchEnabled) {
      return {
        allowed: false,
        statusCode: 503,
        code: 'KILL_SWITCH_ACTIVE',
        message: 'Evan’s live avatar is temporarily paused right now — please check back soon.',
      };
    }

    await this.syncFromFirestore(false);

    if (this.dailySessionCap > 0 && this.totalSessionsToday >= this.dailySessionCap) {
      return {
        allowed: false,
        statusCode: 429,
        code: 'DAILY_SESSION_CAP_REACHED',
        message: `Today’s live demo limit (${this.dailySessionCap} sessions/day) has been reached — it resets automatically at midnight UTC.`,
      };
    }

    const ipHash = hashClientIp(clientIp);
    const ipCount = this.ipSessionsToday.get(ipHash) ?? 0;
    if (this.dailyPerIpSessionCap > 0 && ipCount >= this.dailyPerIpSessionCap) {
      return {
        allowed: false,
        statusCode: 429,
        code: 'IP_DAILY_CAP_REACHED',
        message: `You’ve reached today’s per-visitor session limit (${this.dailyPerIpSessionCap} sessions/day) — resets at midnight UTC.`,
      };
    }

    this.totalSessionsToday += 1;
    this.ipSessionsToday.set(ipHash, ipCount + 1);
    void this.incrementFirestoreCounters(this.activeDateUtc, 'totalSessions', 'ipSessions', ipHash);
    return { allowed: true };
  }

  getSnapshot(): SpendGuardSnapshot {
    this.rollDateIfNeeded();
    return {
      dateUtc: this.activeDateUtc,
      killSwitchEnabled: this.killSwitchEnabled,
      totalSessionsToday: this.totalSessionsToday,
      dailySessionCap: this.dailySessionCap,
      anamTokensToday: this.anamTokensToday,
      dailyAnamSessionCap: this.dailyAnamSessionCap,
      dailyPerIpSessionCap: this.dailyPerIpSessionCap,
      maxSessionDurationSec: this.maxSessionDurationSec,
      sessionIdleTimeoutSec: this.sessionIdleTimeoutSec,
      firestoreBacked: this.firestoreEnabled && this.firestoreSynced,
    };
  }
}
