import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';

export interface TranscriptItem {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  timestamp: string;
  finished: boolean;
}

interface TranscriptDrawerProps {
  open: boolean;
  onClose: () => void;
  items: TranscriptItem[];
  personaName: string;
  sessionActive: boolean;
  onSendSuggestedPrompt: (prompt: string) => void;
}

const SUGGESTED_PROMPTS = [
  'What are you building for Neon Christmas right now?',
  'Tell me about your Enterprise AI GTM role at Google Cloud in SoCal.',
  'How did your past roles at AWS and Deloitte shape your AI work?',
];

export function TranscriptDrawer({
  open,
  onClose,
  items,
  personaName,
  sessionActive,
  onSendSuggestedPrompt,
}: TranscriptDrawerProps) {
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open) {
      scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [items, open]);

  if (!open) return null;

  return (
    <>
      <div className="drawer-backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        className="drawer-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Live Conversation Transcript"
        data-testid="transcript-drawer"
      >
        <div className="drawer-header">
          <h2 className="drawer-title">✦ Live Transcript</h2>
          <button
            type="button"
            className="drawer-close"
            onClick={onClose}
            aria-label="Close transcript drawer"
          >
            <X size={16} />
          </button>
        </div>

        <div className="drawer-body">
          {items.length === 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <p className="inline-note">
                Real-time speech transcripts from Gemini 4 Live appear here as you talk.
                Speak naturally or interrupt at any time.
              </p>

              <div className="section-label">
                <span>Grounded Conversation Starters</span>
              </div>

              <div className="prompt-suggestions">
                {SUGGESTED_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="prompt-pill"
                    disabled={!sessionActive}
                    onClick={() => onSendSuggestedPrompt(prompt)}
                    title={
                      sessionActive
                        ? 'Send directly to live Gemini session'
                        : 'Start a live conversation first'
                    }
                  >
                    “{prompt}”
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="transcript-list">
              {items.map((item) => (
                <div key={item.id} className={`transcript-entry ${item.role}`}>
                  {item.role !== 'system' && (
                    <div className="transcript-meta">
                      <span>{item.role === 'user' ? 'You' : personaName}</span>
                      <span>{item.timestamp}</span>
                    </div>
                  )}
                  <p className="transcript-text">
                    {item.text}
                    {!item.finished && (
                      <span
                        style={{
                          color: 'var(--neon-amber)',
                          marginLeft: '4px',
                        }}
                      >
                        ▍
                      </span>
                    )}
                  </p>
                </div>
              ))}
              <div ref={scrollEndRef} />
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
