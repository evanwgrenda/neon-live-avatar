import type {
  ClientMessage,
  ServerMessage,
  SessionStartConfig,
} from '../../../shared/protocol';

export interface LiveSessionHandlers {
  onOpen?: () => void;
  onClose?: (code: number, reason: string) => void;
  onSocketError?: (message: string) => void;
  onServerMessage: (message: ServerMessage) => void;
  onAudioChunk: (pcm24kInt16: ArrayBuffer, receivedAtMs: number) => void;
}

export function buildLiveWebSocketUrl(
  locationLike: Pick<Location, 'protocol' | 'host'> = window.location,
): string {
  const protocol = locationLike.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${locationLike.host}/ws/live`;
}

export class LiveSessionClient {
  private ws: WebSocket | null = null;
  private readonly handlers: LiveSessionHandlers;

  constructor(handlers: LiveSessionHandlers) {
    this.handlers = handlers;
  }

  public get isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  public connect(config?: SessionStartConfig): void {
    this.disconnect(false);

    const url = buildLiveWebSocketUrl(window.location);
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      this.handlers.onOpen?.();
      this.sendJson({
        type: 'session.start',
        config,
      });
    };

    ws.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        this.handlers.onAudioChunk(event.data, performance.now());
        return;
      }

      if (typeof event.data === 'string') {
        try {
          const parsed = JSON.parse(event.data) as ServerMessage;
          this.handlers.onServerMessage(parsed);
        } catch {
          this.handlers.onSocketError?.('Received malformed control frame from server.');
        }
      }
    };

    ws.onerror = () => {
      this.handlers.onSocketError?.('WebSocket connection error on /ws/live.');
    };

    ws.onclose = (event) => {
      if (this.ws === ws) {
        this.ws = null;
      }
      this.handlers.onClose?.(event.code, event.reason);
    };
  }

  public sendJson(message: ClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(message));
    return true;
  }

  public sendAudioFrame(pcm16kInt16: ArrayBuffer): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(pcm16kInt16);
    return true;
  }

  public sendInterrupt(): boolean {
    return this.sendJson({ type: 'client.interrupt' });
  }

  public sendTextTurn(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    return this.sendJson({ type: 'text.turn', text: trimmed });
  }

  public disconnect(sendStop = true): void {
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    if (sendStop && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'session.stop' } satisfies ClientMessage));
      } catch {
        // Ignore send errors while tearing down
      }
    }
    try {
      ws.close(1000, 'Client ended session');
    } catch {
      // Ignore close errors
    }
  }
}
