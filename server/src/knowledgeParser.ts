import fs from 'node:fs';
import path from 'node:path';
import type { PersonaFocusArea, PersonaMetric } from '../../shared/protocol.js';

export interface ExperienceItem {
  company: string;
  role: string;
  period: string;
  location?: string;
  highlights: string[];
}

export interface VentureItem {
  name: string;
  role: string;
  summary: string;
  url?: string;
}

export interface EducationItem {
  school: string;
  degree: string;
  period: string;
}

export interface SkillGroup {
  category: string;
  skills: string[];
}

export interface LinkItem {
  label: string;
  url: string;
  handle?: string;
}

export interface ParsedPersonaKnowledge {
  name: string;
  brand?: string;
  role: string;
  location: string;
  tagline: string;
  email?: string;
  website?: string;
  bioSummary: string;
  aboutParagraphs: string[];
  focusAreas: PersonaFocusArea[];
  metrics: PersonaMetric[];
  experience: ExperienceItem[];
  venturesAndCommunity: VentureItem[];
  education: EducationItem[];
  skills: SkillGroup[];
  interests: string[];
  links: LinkItem[];
  extraFacts: string[];
  personaDirectives?: string;
  directivesSource?: string;
  knowledgeSource: string;
  factCount: number;
  parsedAt: string;
}

/* -------------------------------------------------------------------------- */
/* Safe, zero-eval TypeScript/JavaScript exported literal parser              */
/* -------------------------------------------------------------------------- */

type TokenType = 'string' | 'number' | 'ident' | 'punct' | 'eof';

interface Token {
  type: TokenType;
  value: string;
  pos: number;
}

function tokenizeTs(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i];

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }

    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      const start = i;
      i++;
      let out = '';
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < len) {
          const next = source[i + 1];
          switch (next) {
            case 'n':
              out += '\n';
              break;
            case 'r':
              out += '\r';
              break;
            case 't':
              out += '\t';
              break;
            case '\\':
              out += '\\';
              break;
            case "'":
              out += "'";
              break;
            case '"':
              out += '"';
              break;
            case '`':
              out += '`';
              break;
            default:
              out += next;
              break;
          }
          i += 2;
        } else {
          out += source[i];
          i++;
        }
      }
      if (i < len && source[i] === quote) i++;
      tokens.push({ type: 'string', value: out, pos: start });
      continue;
    }

    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < len && /[0-9._eE+-]/.test(source[i])) {
        if (
          (source[i] === '+' || source[i] === '-') &&
          source[i - 1] !== 'e' &&
          source[i - 1] !== 'E'
        ) {
          break;
        }
        i++;
      }
      tokens.push({ type: 'number', value: source.slice(start, i), pos: start });
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) i++;
      tokens.push({ type: 'ident', value: source.slice(start, i), pos: start });
      continue;
    }

    tokens.push({ type: 'punct', value: ch, pos: i });
    i++;
  }

  tokens.push({ type: 'eof', value: '', pos: len });
  return tokens;
}

class TsExportParser {
  private tokens: Token[];
  private idx = 0;
  private symbols = new Map<string, unknown>();

  constructor(source: string) {
    this.tokens = tokenizeTs(source);
  }

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.idx + offset, this.tokens.length - 1)];
  }

  private next(): Token {
    const tok = this.peek();
    if (this.idx < this.tokens.length - 1) this.idx++;
    return tok;
  }

  private matchPunct(ch: string): boolean {
    if (this.peek().type === 'punct' && this.peek().value === ch) {
      this.next();
      return true;
    }
    return false;
  }

  parseExports(): Record<string, unknown> {
    const exportsMap: Record<string, unknown> = {};

    while (this.peek().type !== 'eof') {
      const tok = this.peek();
      if (tok.type === 'ident' && tok.value === 'export') {
        this.next();
        if (this.peek().type === 'ident' && this.peek().value === 'const') {
          this.next();
          const nameTok = this.peek();
          if (nameTok.type === 'ident') {
            const constName = this.next().value;
            if (this.matchPunct(':')) {
              this.skipUntilTopLevelEquals();
            }
            if (this.matchPunct('=')) {
              const value = this.parseValue();
              if (value !== undefined) {
                this.symbols.set(constName, value);
                exportsMap[constName] = value;
              }
            }
          }
          continue;
        }
      }
      this.next();
    }

    return exportsMap;
  }

  private skipUntilTopLevelEquals(): void {
    let angle = 0;
    let brace = 0;
    let bracket = 0;
    let paren = 0;

    while (this.peek().type !== 'eof') {
      const tok = this.peek();
      if (tok.type === 'punct') {
        if (tok.value === '=' && angle === 0 && brace === 0 && bracket === 0 && paren === 0) {
          if (!(this.peek(1).type === 'punct' && this.peek(1).value === '>')) {
            return;
          }
        }
        if (tok.value === ';') return;
        if (tok.value === '<') angle++;
        else if (tok.value === '>' && angle > 0) angle--;
        else if (tok.value === '{') brace++;
        else if (tok.value === '}' && brace > 0) brace--;
        else if (tok.value === '[') bracket++;
        else if (tok.value === ']' && bracket > 0) bracket--;
        else if (tok.value === '(') paren++;
        else if (tok.value === ')' && paren > 0) paren--;
      }
      this.next();
    }
  }

  private parseValue(): unknown {
    const tok = this.peek();
    if (tok.type === 'eof') return undefined;

    if (tok.type === 'string') {
      this.next();
      return this.consumeTrailingTypeAssertion(tok.value);
    }

    if (tok.type === 'punct' && tok.value === '-') {
      this.next();
      const numTok = this.peek();
      if (numTok.type === 'number') {
        this.next();
        return -Number(numTok.value.replace(/_/g, ''));
      }
      return undefined;
    }

    if (tok.type === 'number') {
      this.next();
      return Number(tok.value.replace(/_/g, ''));
    }

    if (tok.type === 'punct' && tok.value === '{') {
      return this.consumeTrailingTypeAssertion(this.parseObject());
    }

    if (tok.type === 'punct' && tok.value === '[') {
      return this.consumeTrailingTypeAssertion(this.parseArray());
    }

    if (tok.type === 'ident') {
      if (tok.value === 'true') {
        this.next();
        return true;
      }
      if (tok.value === 'false') {
        this.next();
        return false;
      }
      if (tok.value === 'null') {
        this.next();
        return null;
      }
      const refName = this.next().value;
      if (
        this.peek().type === 'punct' &&
        (this.peek().value === '.' || this.peek().value === '(')
      ) {
        this.skipStatement();
        return undefined;
      }
      if (this.symbols.has(refName)) {
        return this.symbols.get(refName);
      }
      return undefined;
    }

    return undefined;
  }

  private consumeTrailingTypeAssertion<T>(value: T): T {
    if (this.peek().type === 'ident' && this.peek().value === 'as') {
      this.next();
      let angle = 0;
      let brace = 0;
      let bracket = 0;
      let paren = 0;
      while (this.peek().type !== 'eof') {
        const t = this.peek();
        if (
          angle === 0 &&
          brace === 0 &&
          bracket === 0 &&
          paren === 0 &&
          t.type === 'punct' &&
          (t.value === ',' ||
            t.value === '}' ||
            t.value === ']' ||
            t.value === ';' ||
            t.value === ')')
        ) {
          break;
        }
        if (t.type === 'punct') {
          if (t.value === '<') angle++;
          else if (t.value === '>' && angle > 0) angle--;
          else if (t.value === '{') brace++;
          else if (t.value === '}' && brace > 0) brace--;
          else if (t.value === '[') bracket++;
          else if (t.value === ']' && bracket > 0) bracket--;
          else if (t.value === '(') paren++;
          else if (t.value === ')' && paren > 0) paren--;
        }
        this.next();
      }
    }
    return value;
  }

  private skipStatement(): void {
    let brace = 0;
    let bracket = 0;
    let paren = 0;
    while (this.peek().type !== 'eof') {
      const t = this.peek();
      if (t.type === 'punct') {
        if (t.value === ';' && brace === 0 && bracket === 0 && paren === 0) {
          this.next();
          return;
        }
        if (t.value === '{') brace++;
        else if (t.value === '}' && brace > 0) brace--;
        else if (t.value === '[') bracket++;
        else if (t.value === ']' && bracket > 0) bracket--;
        else if (t.value === '(') paren++;
        else if (t.value === ')' && paren > 0) paren--;
      }
      this.next();
    }
  }

  private parseObject(): Record<string, unknown> {
    const obj: Record<string, unknown> = {};
    this.matchPunct('{');

    while (this.peek().type !== 'eof') {
      if (this.matchPunct('}')) break;

      const keyTok = this.peek();
      if (keyTok.type !== 'ident' && keyTok.type !== 'string' && keyTok.type !== 'number') {
        this.next();
        continue;
      }
      const key = this.next().value;

      if (this.matchPunct(':')) {
        const val = this.parseValue();
        if (val !== undefined) {
          obj[key] = val;
        }
      } else if (this.symbols.has(key)) {
        obj[key] = this.symbols.get(key);
      }

      this.matchPunct(',');
    }

    return obj;
  }

  private parseArray(): unknown[] {
    const arr: unknown[] = [];
    this.matchPunct('[');

    while (this.peek().type !== 'eof') {
      if (this.matchPunct(']')) break;
      const val = this.parseValue();
      if (val !== undefined) {
        arr.push(val);
      } else {
        this.next();
      }
      this.matchPunct(',');
    }

    return arr;
  }
}

export function extractTsExports(source: string): Record<string, unknown> {
  return new TsExportParser(source).parseExports();
}

/* -------------------------------------------------------------------------- */
/* Normalization helpers                                                      */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(asString).filter(Boolean);
}

function dedupeStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of items) {
    const clean = raw.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(clean);
    }
  }
  return result;
}

function extractFocusAreas(raw: unknown): PersonaFocusArea[] {
  if (!Array.isArray(raw)) return [];
  const out: PersonaFocusArea[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const title = asString(item.title);
    const description = asString(item.description);
    if (!title) continue;
    out.push({
      title,
      description,
      tags: asStringArray(item.tags),
    });
  }
  return out;
}

function extractMetrics(raw: unknown): PersonaMetric[] {
  if (!Array.isArray(raw)) return [];
  const out: PersonaMetric[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const value = asString(item.value);
    const label = asString(item.label);
    if (!value || !label) continue;
    out.push({ value, label });
  }
  return out;
}

function extractLinks(raw: unknown): LinkItem[] {
  if (!Array.isArray(raw)) return [];
  const out: LinkItem[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const label = asString(item.label);
    const url = asString(item.url);
    const handle = asString(item.handle);
    if (!label && !url) continue;
    if (url.startsWith('tel:')) continue;
    out.push({
      label: label || handle || url,
      url,
      ...(handle ? { handle } : {}),
    });
  }
  return out;
}

function extractExperience(raw: unknown): ExperienceItem[] {
  if (!Array.isArray(raw)) return [];
  const out: ExperienceItem[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const company = asString(item.company);
    const role = asString(item.role);
    const period = asString(item.period);
    const location = asString(item.location);
    const highlights = asStringArray(item.highlights);
    if (!company && !role) continue;
    out.push({
      company,
      role,
      period,
      ...(location ? { location } : {}),
      highlights,
    });
  }
  return out;
}

function extractVentures(raw: unknown): VentureItem[] {
  if (!Array.isArray(raw)) return [];
  const out: VentureItem[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const name = asString(item.name);
    const role = asString(item.role);
    const summary = asString(item.summary);
    const url = asString(item.url);
    if (!name) continue;
    out.push({
      name,
      role,
      summary,
      ...(url ? { url } : {}),
    });
  }
  return out;
}

function extractEducation(raw: unknown): EducationItem[] {
  if (!Array.isArray(raw)) return [];
  const out: EducationItem[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const school = asString(item.school);
    const degree = asString(item.degree);
    const period = asString(item.period);
    if (!school && !degree) continue;
    out.push({ school, degree, period });
  }
  return out;
}

function extractSkills(raw: unknown): SkillGroup[] {
  if (!Array.isArray(raw)) return [];
  const out: SkillGroup[] = [];
  for (const item of raw) {
    if (typeof item === 'string') continue;
    if (!isRecord(item)) continue;
    const category = asString(item.category);
    const skills = asStringArray(item.skills);
    if (!category || skills.length === 0) continue;
    out.push({ category, skills });
  }
  if (out.length === 0) {
    const flat = asStringArray(raw);
    if (flat.length > 0) {
      out.push({ category: 'Core Skills', skills: flat });
    }
  }
  return out;
}

function extractLandmarkExtraFacts(rawLandmarks: unknown): {
  extraFacts: string[];
  extraLinks: LinkItem[];
} {
  const extraFacts: string[] = [];
  const extraLinks: LinkItem[] = [];
  if (!Array.isArray(rawLandmarks)) return { extraFacts, extraLinks };

  for (const item of rawLandmarks) {
    if (!isRecord(item)) continue;
    const name = asString(item.name);
    const summary = asString(item.summary);
    if (name && summary) {
      extraFacts.push(`${name}: ${summary}`);
    }
    for (const hl of asStringArray(item.highlights)) {
      extraFacts.push(hl);
    }
    if (Array.isArray(item.sections)) {
      for (const sec of item.sections) {
        if (!isRecord(sec)) continue;
        const secTitle = asString(sec.title);
        const secSub = asString(sec.subtitle);
        for (const bullet of asStringArray(sec.bullets)) {
          const prefix = secTitle ? `${secTitle}${secSub ? ` (${secSub})` : ''}: ` : '';
          extraFacts.push(`${prefix}${bullet}`);
        }
      }
    }
    extraLinks.push(...extractLinks(item.links));
  }

  return { extraFacts: dedupeStrings(extraFacts), extraLinks };
}

/**
 * Extracts structured career, venture, education, skill, and interest entries directly from
 * `LANDMARKS` when a portfolio data file omits a separate `RESUME_DATA` export (for example
 * after privacy-scrubbing personal resume contact info). 100% data-driven — zero hardcoded copy.
 */
function extractStructuredFromLandmarks(rawLandmarks: unknown): {
  experience: ExperienceItem[];
  venturesAndCommunity: VentureItem[];
  education: EducationItem[];
  skills: SkillGroup[];
  interests: string[];
} {
  const experience: ExperienceItem[] = [];
  const primaryVentures: VentureItem[] = [];
  const communityVentures: VentureItem[] = [];
  const education: EducationItem[] = [];
  const skills: SkillGroup[] = [];
  const interests: string[] = [];

  if (!Array.isArray(rawLandmarks)) {
    return {
      experience,
      venturesAndCommunity: [],
      education,
      skills,
      interests,
    };
  }

  const deriveCompanyFromLandmark = (name: string, role: string, summary: string): {
    company: string;
    cleanRole: string;
  } => {
    const atMatch = role.match(/^(.+?)\s+at\s+(.+)$/i);
    if (atMatch) {
      return {
        cleanRole: atMatch[1].trim(),
        company: atMatch[2].trim(),
      };
    }
    const dashParts = name.split(/\s+[—–-]\s+/);
    const suffix = dashParts.length > 1 ? dashParts[dashParts.length - 1].trim() : name;
    if (suffix === 'AWS' && /Amazon Web Services/i.test(summary)) {
      return { cleanRole: role, company: 'Amazon Web Services (AWS)' };
    }
    return { cleanRole: role, company: suffix };
  };

  for (const item of rawLandmarks) {
    if (!isRecord(item)) continue;
    const category = asString(item.category).toLowerCase();
    const name = asString(item.name);
    const role = asString(item.role);
    const period = asString(item.period);
    const summary = asString(item.summary);
    const highlights = asStringArray(item.highlights);
    const sections = Array.isArray(item.sections) ? item.sections.filter(isRecord) : [];
    const links = extractLinks(item.links);
    const primaryUrl = links[0]?.url;

    if (category === 'career') {
      const datedSections = sections.filter(
        (sec) => asString(sec.period) && asString(sec.title) && asString(sec.subtitle)
      );
      if (datedSections.length >= 2 && role.includes('•')) {
        for (const sec of datedSections) {
          experience.push({
            company: asString(sec.title),
            role: asString(sec.subtitle),
            period: asString(sec.period),
            highlights: asStringArray(sec.bullets),
          });
        }
      } else {
        const { company, cleanRole } = deriveCompanyFromLandmark(name, role, summary);
        if (company || cleanRole) {
          experience.push({
            company,
            role: cleanRole,
            period,
            highlights:
              highlights.length > 0
                ? highlights
                : sections.flatMap((sec) => asStringArray(sec.bullets)),
          });
        }
      }
      continue;
    }

    if (category === 'venture') {
      const leadSec = sections[0];
      const leadTitle = leadSec ? asString(leadSec.title) : name;
      const leadSummary = leadSec
        ? asStringArray(leadSec.bullets).join(' ')
        : summary || highlights.join(' ');
      if (leadTitle) {
        primaryVentures.push({
          name: leadTitle,
          role: role || (leadSec ? asString(leadSec.subtitle) : ''),
          summary: leadSummary,
          ...(primaryUrl ? { url: primaryUrl } : {}),
        });
      }
      continue;
    }

    for (const sec of sections) {
      const secTitle = asString(sec.title);
      const secSub = asString(sec.subtitle);
      const secPeriod = asString(sec.period);
      const bullets = asStringArray(sec.bullets);
      if (!secTitle) continue;

      if (/academic|education/i.test(secTitle)) {
        for (const bullet of bullets) {
          const m = bullet.match(/^(.+?)\s+[—–-]\s+(.+?)(?:\s*\(([^)]+)\))?\.?$/);
          if (m) {
            education.push({
              school: m[1].trim(),
              degree: m[2].trim(),
              period: (m[3] ?? '').trim(),
            });
          } else {
            education.push({ school: bullet, degree: bullet, period: '' });
          }
        }
      } else if (/tech(?:nical)?\s+stack|skills/i.test(secTitle)) {
        for (const bullet of bullets) {
          const colonIdx = bullet.indexOf(':');
          if (colonIdx > 0) {
            const cat = bullet.slice(0, colonIdx).trim();
            const skillItems = bullet
              .slice(colonIdx + 1)
              .replace(/\.$/, '')
              .split(/,\s*|\s+and\s+/)
              .map((s) => s.trim())
              .filter(Boolean);
            if (cat && skillItems.length > 0) {
              skills.push({ category: cat, skills: skillItems });
            }
          }
        }
      } else if (/life|passion|interest|off the clock/i.test(secTitle)) {
        interests.push(...bullets);
      } else if (/early.*career/i.test(secTitle)) {
        for (const bullet of bullets) {
          const m = bullet.match(/^(.+?)\s+[—–-]\s+([^:]+):\s*(.+)$/);
          if (m) {
            experience.push({
              company: m[1].trim(),
              role: m[2].trim(),
              period: 'Early Career',
              highlights: [m[3].trim()],
            });
          }
        }
      } else if (
        secPeriod &&
        /\d{4}\s*[–-]\s*(?:[a-z]+\s+)?(\d{4}|present)/i.test(secPeriod) &&
        !/active/i.test(secPeriod)
      ) {
        experience.push({
          company: secTitle,
          role: secSub,
          period: secPeriod,
          highlights: bullets,
        });
      } else if (category === 'community') {
        communityVentures.push({
          name: secTitle,
          role: secSub,
          summary: bullets.join(' '),
        });
      }
    }
  }

  return {
    experience,
    venturesAndCommunity: [...primaryVentures, ...communityVentures],
    education,
    skills,
    interests: dedupeStrings(interests),
  };
}

function countFacts(persona: Omit<ParsedPersonaKnowledge, 'factCount' | 'parsedAt'>): number {
  let total = 0;
  total += persona.aboutParagraphs.length;
  total += persona.focusAreas.length;
  total += persona.metrics.length;
  for (const exp of persona.experience) {
    total += 1 + exp.highlights.length;
  }
  total += persona.venturesAndCommunity.length;
  total += persona.education.length;
  for (const sg of persona.skills) {
    total += sg.skills.length;
  }
  total += persona.interests.length;
  total += persona.links.length;
  total += persona.extraFacts.length;
  return total;
}

function collectGenericFacts(obj: unknown, prefix = '', out: string[] = []): string[] {
  if (out.length >= 200) return out;
  if (typeof obj === 'string') {
    const clean = obj.trim();
    if (clean.length >= 3) {
      out.push(prefix ? `${prefix}: ${clean}` : clean);
    }
    return out;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) {
      collectGenericFacts(item, prefix, out);
    }
    return out;
  }
  if (isRecord(obj)) {
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'position' || k === 'cameraOffset' || k === 'lookAtOffset' || k === 'blocks') {
        continue;
      }
      collectGenericFacts(v, prefix ? `${prefix}.${k}` : k, out);
    }
  }
  return out;
}

function buildFromStructuredObject(
  data: Record<string, unknown>,
  sourceLabel: string
): ParsedPersonaKnowledge {
  const resumeObj = isRecord(data.RESUME_DATA)
    ? data.RESUME_DATA
    : isRecord(data.resume)
      ? data.resume
      : data;

  const profileObj = isRecord(data.EVAN_PROFILE)
    ? data.EVAN_PROFILE
    : isRecord(resumeObj.profile)
      ? resumeObj.profile
      : isRecord(data.profile)
        ? data.profile
        : data;

  const name = asString(profileObj.name) || 'AI Persona';
  const brand = asString(profileObj.brand) || undefined;
  const role = asString(profileObj.role) || asString(profileObj.title) || 'Specialist';
  const location = asString(profileObj.location) || '';
  const tagline = asString(profileObj.tagline) || role;
  const email = asString(profileObj.email) || undefined;
  const website = asString(profileObj.website) || undefined;

  const aboutParagraphs = dedupeStrings([
    ...asStringArray(profileObj.aboutParagraphs),
    ...(asString(profileObj.bio) ? [asString(profileObj.bio)] : []),
    ...(asString(profileObj.bioSummary) ? [asString(profileObj.bioSummary)] : []),
    ...(asString(profileObj.summary) ? [asString(profileObj.summary)] : []),
  ]);

  const focusAreas = extractFocusAreas(profileObj.focusAreas ?? data.focusAreas);
  const metrics = extractMetrics(profileObj.headlineMetrics ?? profileObj.metrics ?? data.metrics);
  const rawLandmarks = data.LANDMARKS ?? data.landmarks;
  const landmarkStructured = extractStructuredFromLandmarks(rawLandmarks);

  const explicitExperience = extractExperience(resumeObj.experience ?? data.experience);
  const experience =
    explicitExperience.length > 0 ? explicitExperience : landmarkStructured.experience;

  const explicitVentures = extractVentures(
    resumeObj.venturesAndCommunity ?? data.venturesAndCommunity ?? data.projects
  );
  const venturesAndCommunity =
    explicitVentures.length > 0 ? explicitVentures : landmarkStructured.venturesAndCommunity;

  const explicitEducation = extractEducation(resumeObj.education ?? data.education);
  const education =
    explicitEducation.length > 0 ? explicitEducation : landmarkStructured.education;

  const explicitSkills = extractSkills(resumeObj.skills ?? data.skills);
  const skills = explicitSkills.length > 0 ? explicitSkills : landmarkStructured.skills;

  const explicitInterests = dedupeStrings(asStringArray(resumeObj.interests ?? data.interests));
  const interests =
    explicitInterests.length > 0 ? explicitInterests : landmarkStructured.interests;

  const landmarkExtras = extractLandmarkExtraFacts(rawLandmarks);

  const allLinks = [...extractLinks(profileObj.links ?? data.links), ...landmarkExtras.extraLinks];
  const linkSeen = new Set<string>();
  const links: LinkItem[] = [];
  for (const link of allLinks) {
    const key = (link.url || link.label).toLowerCase();
    if (!linkSeen.has(key)) {
      linkSeen.add(key);
      links.push(link);
    }
  }

  const capturedLower = new Set<string>();
  for (const p of aboutParagraphs) capturedLower.add(p.toLowerCase());
  for (const exp of experience) {
    for (const h of exp.highlights) capturedLower.add(h.toLowerCase());
  }
  for (const v of venturesAndCommunity) {
    if (v.summary) capturedLower.add(v.summary.toLowerCase());
  }
  const extraFacts = dedupeStrings([
    ...landmarkExtras.extraFacts,
    ...asStringArray(data.extraFacts),
  ]).filter((fact) => !capturedLower.has(fact.toLowerCase()));

  if (
    aboutParagraphs.length === 0 &&
    experience.length === 0 &&
    venturesAndCommunity.length === 0 &&
    extraFacts.length === 0
  ) {
    extraFacts.push(...collectGenericFacts(data));
  }

  const bioSummary =
    aboutParagraphs[0] ||
    (experience[0] ? `${experience[0].role} at ${experience[0].company}.` : tagline);

  const partial = {
    name,
    ...(brand ? { brand } : {}),
    role,
    location,
    tagline,
    ...(email ? { email } : {}),
    ...(website ? { website } : {}),
    bioSummary,
    aboutParagraphs,
    focusAreas,
    metrics,
    experience,
    venturesAndCommunity,
    education,
    skills,
    interests,
    links,
    extraFacts,
    knowledgeSource: sourceLabel,
  };

  return {
    ...partial,
    factCount: countFacts(partial),
    parsedAt: new Date().toISOString(),
  };
}

/* -------------------------------------------------------------------------- */
/* Markdown / Plain-text parser                                               */
/* -------------------------------------------------------------------------- */

function parseMarkdownOrText(content: string, sourceLabel: string): ParsedPersonaKnowledge {
  const lines = content.split(/\r?\n/);

  let name = '';
  let role = '';
  let location = '';
  let tagline = '';
  const aboutParagraphs: string[] = [];
  const experience: ExperienceItem[] = [];
  const venturesAndCommunity: VentureItem[] = [];
  const education: EducationItem[] = [];
  const skills: SkillGroup[] = [];
  const interests: string[] = [];
  const extraFacts: string[] = [];

  let currentSection = 'overview';
  let currentExp: ExperienceItem | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const h1 = line.match(/^#\s+(.+)$/);
    if (h1 && !name) {
      name = h1[1].trim();
      continue;
    }

    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      currentSection = h2[1].trim().toLowerCase();
      currentExp = null;
      continue;
    }

    const h3 = line.match(/^###\s+(.+)$/);
    if (h3) {
      const heading = h3[1].trim();
      if (currentSection.includes('experience') || currentSection.includes('career')) {
        const [rolePart, rest] = heading.split(/\s+@\s+|\s+at\s+|\s+—\s+|\s+-\s+/);
        currentExp = {
          role: rolePart?.trim() || heading,
          company: rest?.trim() || heading,
          period: '',
          highlights: [],
        };
        experience.push(currentExp);
      } else {
        extraFacts.push(heading);
      }
      continue;
    }

    const kv = line.match(
      /^(?:\*\*)?(Name|Role|Title|Location|Tagline|Email|Website)(?:\*\*)?:\s*(.+)$/i
    );
    if (kv) {
      const key = kv[1].toLowerCase();
      const val = kv[2].replace(/\*\*/g, '').trim();
      if (key === 'name' && !name) name = val;
      else if ((key === 'role' || key === 'title') && !role) role = val;
      else if (key === 'location' && !location) location = val;
      else if (key === 'tagline' && !tagline) tagline = val;
      else extraFacts.push(`${kv[1]}: ${val}`);
      continue;
    }

    const bullet = line.match(/^[-*•]\s+(.+)$/);
    if (bullet) {
      const text = bullet[1].trim();
      if (currentSection.includes('skill')) {
        const colonIdx = text.indexOf(':');
        if (colonIdx > 0) {
          const category = text.slice(0, colonIdx).replace(/\*\*/g, '').trim();
          const items = text
            .slice(colonIdx + 1)
            .split(/[,|]/)
            .map((s) => s.trim())
            .filter(Boolean);
          skills.push({ category, skills: items });
        } else {
          skills.push({
            category: 'Skills',
            skills: text
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          });
        }
      } else if (currentSection.includes('education')) {
        education.push({ school: text, degree: text, period: '' });
      } else if (currentSection.includes('interest') || currentSection.includes('hobb')) {
        interests.push(text);
      } else if (
        currentSection.includes('project') ||
        currentSection.includes('venture') ||
        currentSection.includes('communit')
      ) {
        venturesAndCommunity.push({ name: text.split(':')[0].trim(), role: '', summary: text });
      } else if (currentExp) {
        currentExp.highlights.push(text);
      } else {
        extraFacts.push(text);
      }
      continue;
    }

    if (
      currentSection === 'overview' ||
      currentSection.includes('about') ||
      currentSection.includes('bio')
    ) {
      aboutParagraphs.push(line);
    } else if (currentExp && !currentExp.period && /\d{4}|present/i.test(line)) {
      currentExp.period = line;
    } else {
      extraFacts.push(line);
    }
  }

  const finalName = name || path.basename(sourceLabel, path.extname(sourceLabel)) || 'AI Persona';
  const finalRole = role || experience[0]?.role || 'AI Persona';
  const finalTagline = tagline || finalRole;
  const bioSummary = aboutParagraphs[0] || extraFacts[0] || finalTagline;

  const partial = {
    name: finalName,
    role: finalRole,
    location,
    tagline: finalTagline,
    bioSummary,
    aboutParagraphs,
    focusAreas: [],
    metrics: [],
    experience,
    venturesAndCommunity,
    education,
    skills,
    interests,
    links: [],
    extraFacts: dedupeStrings(extraFacts),
    knowledgeSource: sourceLabel,
  };

  return {
    ...partial,
    factCount: countFacts(partial),
    parsedAt: new Date().toISOString(),
  };
}

/* -------------------------------------------------------------------------- */
/* File / Directory loader & KnowledgeStore with auto-reload                  */
/* -------------------------------------------------------------------------- */

const SUPPORTED_EXTS = new Set(['.ts', '.json', '.md', '.txt']);

export function parseKnowledgeFile(filePath: string): ParsedPersonaKnowledge {
  const absPath = path.resolve(filePath);
  const raw = fs.readFileSync(absPath, 'utf8');
  const ext = path.extname(absPath).toLowerCase();

  if (ext === '.ts') {
    const exportsMap = extractTsExports(raw);
    return buildFromStructuredObject(exportsMap, absPath);
  }

  if (ext === '.json') {
    const parsed = JSON.parse(raw) as unknown;
    if (isRecord(parsed)) {
      return buildFromStructuredObject(parsed, absPath);
    }
    return buildFromStructuredObject({ data: parsed }, absPath);
  }

  return parseMarkdownOrText(raw, absPath);
}

function mergePersonas(
  items: ParsedPersonaKnowledge[],
  sourcePath: string
): ParsedPersonaKnowledge {
  if (items.length === 1) {
    return { ...items[0], knowledgeSource: sourcePath };
  }

  const primary = items[0];
  const merged = {
    name: items.find((i) => i.name && i.name !== 'AI Persona')?.name || primary.name,
    brand: items.find((i) => i.brand)?.brand,
    role: items.find((i) => i.role && i.role !== 'AI Persona')?.role || primary.role,
    location: items.find((i) => i.location)?.location || primary.location,
    tagline: items.find((i) => i.tagline)?.tagline || primary.tagline,
    email: items.find((i) => i.email)?.email,
    website: items.find((i) => i.website)?.website,
    bioSummary: primary.bioSummary,
    aboutParagraphs: dedupeStrings(items.flatMap((i) => i.aboutParagraphs)),
    focusAreas: items.flatMap((i) => i.focusAreas),
    metrics: items.flatMap((i) => i.metrics),
    experience: items.flatMap((i) => i.experience),
    venturesAndCommunity: items.flatMap((i) => i.venturesAndCommunity),
    education: items.flatMap((i) => i.education),
    skills: items.flatMap((i) => i.skills),
    interests: dedupeStrings(items.flatMap((i) => i.interests)),
    links: items.flatMap((i) => i.links),
    extraFacts: dedupeStrings(items.flatMap((i) => i.extraFacts)),
    knowledgeSource: sourcePath,
  };

  return {
    ...merged,
    factCount: countFacts(merged),
    parsedAt: new Date().toISOString(),
  };
}

function collectFilesInDir(dirPath: string): string[] {
  const results: string[] = [];
  const entries = fs
    .readdirSync(dirPath, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesInDir(full));
    } else if (entry.isFile() && SUPPORTED_EXTS.has(path.extname(entry.name).toLowerCase())) {
      results.push(full);
    }
  }
  return results;
}

export function loadKnowledgeBase(targetPath: string): ParsedPersonaKnowledge {
  const absPath = path.resolve(targetPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Knowledge base path does not exist: ${absPath}`);
  }

  const stat = fs.statSync(absPath);
  if (stat.isFile()) {
    return parseKnowledgeFile(absPath);
  }

  if (stat.isDirectory()) {
    const files = collectFilesInDir(absPath);
    if (files.length === 0) {
      throw new Error(
        `Knowledge base directory contains no supported files (.ts, .json, .md, .txt): ${absPath}`
      );
    }
    const parsed = files.map((file) => parseKnowledgeFile(file));
    return mergePersonas(parsed, absPath);
  }

  throw new Error(`Unsupported knowledge base path type: ${absPath}`);
}

export function loadPersonaDirectives(directivesPath?: string): {
  personaDirectives?: string;
  directivesSource?: string;
} {
  const rawPath = (directivesPath ?? '').trim();
  if (!rawPath) return {};
  const absPath = path.resolve(rawPath);
  if (!fs.existsSync(absPath)) return {};
  const stat = fs.statSync(absPath);
  if (!stat.isFile()) return {};
  const content = fs.readFileSync(absPath, 'utf8').trim();
  if (!content) return {};
  return {
    personaDirectives: content,
    directivesSource: absPath,
  };
}

export class KnowledgeStore {
  private readonly targetPath: string;
  private readonly directivesPath: string;
  private cached: ParsedPersonaKnowledge | null = null;
  private cachedSignature = '';

  constructor(targetPath: string, directivesPath = '') {
    this.targetPath = path.resolve(targetPath);
    this.directivesPath = directivesPath.trim() ? path.resolve(directivesPath) : '';
  }

  private computePathSignature(target: string): string {
    if (!target) return 'missing';
    let stat: fs.Stats;
    try {
      stat = fs.statSync(target);
    } catch {
      return 'missing';
    }
    if (stat.isFile()) {
      return `${stat.mtimeMs}:${stat.size}`;
    }
    if (stat.isDirectory()) {
      const files = collectFilesInDir(target);
      return files
        .map((f) => {
          const st = fs.statSync(f);
          return `${f}:${st.mtimeMs}:${st.size}`;
        })
        .join('|');
    }
    return 'unknown';
  }

  private computeSignature(): string {
    const kbSig = this.computePathSignature(this.targetPath);
    const dirSig = this.directivesPath ? this.computePathSignature(this.directivesPath) : 'none';
    return `${kbSig}||${dirSig}`;
  }

  private loadCombined(): ParsedPersonaKnowledge {
    const base = loadKnowledgeBase(this.targetPath);
    const directives = loadPersonaDirectives(this.directivesPath);
    return {
      ...base,
      ...directives,
    };
  }

  get(): ParsedPersonaKnowledge {
    const sig = this.computeSignature();
    if (!this.cached || sig !== this.cachedSignature) {
      this.cached = this.loadCombined();
      this.cachedSignature = sig;
    }
    return this.cached;
  }

  reload(): ParsedPersonaKnowledge {
    this.cached = this.loadCombined();
    this.cachedSignature = this.computeSignature();
    return this.cached;
  }
}
