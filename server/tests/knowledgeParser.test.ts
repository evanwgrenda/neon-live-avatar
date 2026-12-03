import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_KNOWLEDGE_BASE_PATH,
  DEFAULT_PERSONA_DIRECTIVES_PATH,
  FALLBACK_KNOWLEDGE_SNAPSHOT_PATH,
} from '../src/config.js';
import { KnowledgeStore, loadKnowledgeBase } from '../src/knowledgeParser.js';
import { buildPersonaSystemInstruction } from '../src/promptBuilder.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-avatar-kb-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Knowledge Base Parser (worldData.ts, directives & multi-format)', () => {
  it('dynamically parses Evan Grenda current Google + Neon Christmas + past AWS facts from worldData.ts', () => {
    const parsed = loadKnowledgeBase(DEFAULT_KNOWLEDGE_BASE_PATH);

    expect(parsed.name).toBe('Evan Grenda');
    expect(parsed.location).toMatch(/^Marina [Dd]el Rey, CA$/);
    expect(parsed.role).toMatch(/Google/i);
    expect(parsed.role).toMatch(/AI/i);
    expect(parsed.bioSummary).toContain('Gemini');
    expect(parsed.factCount).toBeGreaterThan(40);

    // Career roles: Google current, AWS as previous role, plus historical roles
    const companies = parsed.experience.map((e) => e.company);
    expect(companies[0]).toMatch(/^Google/);
    expect(companies).toEqual(
      expect.arrayContaining([
        'Amazon Web Services (AWS)',
        'Teradata',
        'Deloitte Consulting',
        'Cigna / Express Scripts',
        'Jabil Circuit',
        'Ford Motor Company',
      ])
    );

    const gcpRole = parsed.experience.find((e) => /^Google/i.test(e.company));
    expect(gcpRole?.period).toMatch(/Current|Present/i);
    expect(gcpRole?.role).toMatch(/AI/i);

    const awsRole = parsed.experience.find((e) => e.company.includes('AWS'));
    expect(awsRole?.period).toContain('Aug 2024');
    expect(awsRole?.period).not.toContain('Present');
    expect(awsRole?.highlights.join(' ')).toContain('Voice AI');
    expect(awsRole?.highlights.join(' ')).toContain('Trainium');
    expect(awsRole?.highlights.join(' ')).toContain('Meta Llama');

    const deloitteRole = parsed.experience.find((e) => e.company.includes('Deloitte'));
    expect(deloitteRole?.role).toContain('AI & Data Strategy Manager');
    expect(deloitteRole?.highlights.join(' ')).toContain('HCLS');
    expect(deloitteRole?.highlights.join(' ')).toContain('Vertex AI');
    expect(deloitteRole?.highlights.join(' ')).not.toMatch(/co-?found|found(?:ed|er|ing)/i);

    // Active ventures/community vs past ventures
    expect(parsed.venturesAndCommunity[0]?.name).toContain('Neon Christmas');
    const ventureNames = parsed.venturesAndCommunity.map((v) => v.name).join(' | ');
    expect(ventureNames).toContain('Neon Christmas');
    expect(ventureNames).toContain('Claude LA Community Ambassador');
    expect(ventureNames).toContain('Rooted in Resilience');
    expect(ventureNames).toContain('NeuralFlow');
    expect(ventureNames).toContain('NxtMove Now');

    // Metrics, education, skills, links
    expect(parsed.metrics.map((m) => m.value)).toEqual(
      expect.arrayContaining(['Google', 'Gemini', 'Voice AI'])
    );
    expect(parsed.education.map((e) => e.school)).toEqual(
      expect.arrayContaining([
        "Saint Joseph's University",
        'Auburn University',
        'University of South Carolina',
      ])
    );
    expect(parsed.skills.length).toBeGreaterThanOrEqual(3);
    expect(parsed.links.some((l) => l.url === 'https://neon.grenda.ai')).toBe(true);
    expect(
      parsed.links.some((l) => l.url === 'https://github.com/evanwgrenda/neon-christmas')
    ).toBe(true);
    expect(parsed.links.some((l) => l.url.includes('linkedin.com/in/evan-grenda'))).toBe(true);
    // Personal phone tel: links are filtered out of public avatar readout
    expect(parsed.links.some((l) => l.url.startsWith('tel:'))).toBe(false);
  });

  it('auto-reloads updated .ts knowledge files and persona-directives.md without restarting', async () => {
    const dir = makeTempDir();
    const kbFile = path.join(dir, 'persona.ts');
    const directivesFile = path.join(dir, 'directives.md');

    fs.writeFileSync(
      kbFile,
      `
      export const EVAN_PROFILE = {
        name: 'Maya Lin',
        role: 'Principal Robotics Architect',
        location: 'Seattle, WA',
        tagline: 'Autonomous Systems',
        aboutParagraphs: ['I build real-time perception stacks for surgical robots.'],
        headlineMetrics: [{ value: '12ms', label: 'Control Loop' }],
      };
      `,
      'utf8'
    );
    fs.writeFileSync(directivesFile, 'Always open with surgical perception breakthroughs.', 'utf8');

    const store = new KnowledgeStore(kbFile, directivesFile);
    const first = store.get();
    expect(first.name).toBe('Maya Lin');
    expect(first.role).toBe('Principal Robotics Architect');
    expect(first.personaDirectives).toContain('surgical perception breakthroughs');

    // Update directives file -> KnowledgeStore must automatically re-parse
    await new Promise((r) => setTimeout(r, 25));
    fs.writeFileSync(directivesFile, 'Always open with embodied foundation models.', 'utf8');
    const afterDirectivesEdit = store.get();
    expect(afterDirectivesEdit.personaDirectives).toContain('embodied foundation models');

    // Update knowledge file -> KnowledgeStore must automatically re-parse
    await new Promise((r) => setTimeout(r, 25));
    fs.writeFileSync(
      kbFile,
      `
      export const EVAN_PROFILE = {
        name: 'Maya Lin',
        role: 'VP of Autonomous Systems',
        location: 'San Francisco, CA',
        tagline: 'Next-Gen Embodied AI',
        aboutParagraphs: ['I lead embodied AI research and production robotics deployments.'],
        headlineMetrics: [{ value: '4ms', label: 'Inference Latency' }],
      };
      `,
      'utf8'
    );

    const updated = store.get();
    expect(updated.role).toBe('VP of Autonomous Systems');
    expect(updated.location).toBe('San Francisco, CA');
    expect(updated.metrics[0]?.value).toBe('4ms');
  });

  it('parses Markdown, JSON, and multi-file directories cleanly', () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, '01-bio.md'),
      `# Jordan Rivera
Role: Staff Voice AI Engineer
Location: Austin, TX
Tagline: Real-Time Audio Pipelines

## About
I architect low-latency WebRTC and WebSocket speech agents.

## Experience
### Staff Engineer at PulseAudio AI
2024 - Present
- Cut end-to-end voice latency to 280ms across global edge nodes.

## Skills
- Audio: WebRTC, AudioWorklet, PCM16, Opus
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, '02-projects.json'),
      JSON.stringify({
        venturesAndCommunity: [
          {
            name: 'OpenBargeIn',
            role: 'Creator',
            summary: 'Open-source echo-resilient VAD library.',
          },
        ],
      }),
      'utf8'
    );

    const parsed = loadKnowledgeBase(dir);
    expect(parsed.name).toBe('Jordan Rivera');
    expect(parsed.location).toBe('Austin, TX');
    expect(parsed.experience[0]?.company).toBe('PulseAudio AI');
    expect(parsed.venturesAndCommunity[0]?.name).toBe('OpenBargeIn');
    expect(parsed.skills[0]?.skills).toContain('AudioWorklet');
  });
});

describe('Persona System Prompt Grounding, Directives & Out-of-Scope Deflection', () => {
  it('injects high-priority persona-directives.md near the top with Neon Christmas lead, Google Cloud role, past AWS rule, and deflection rules', () => {
    const store = new KnowledgeStore(
      DEFAULT_KNOWLEDGE_BASE_PATH,
      DEFAULT_PERSONA_DIRECTIVES_PATH
    );
    const parsed = store.get();
    const prompt = buildPersonaSystemInstruction(parsed);

    expect(prompt).toContain('You are Evan Grenda, speaking live in first person');

    // Priority directives must appear BEFORE verified knowledge base
    const directivesIdx = prompt.indexOf('## CONVERSATIONAL LEAD, TONE & PRIORITY DIRECTIVES');
    const kbIdx = prompt.indexOf('## VERIFIED KNOWLEDGE BASE');
    expect(directivesIdx).toBeGreaterThan(0);
    expect(kbIdx).toBeGreaterThan(directivesIdx);

    // Interview directives & brevity framing
    expect(prompt).toContain('Neon Christmas');
    expect(prompt).toContain('Gemini 4 Neon');
    expect(prompt).toContain('Antigravity');
    expect(prompt).toContain('1 to 2 short, breezy sentences MAX');
    expect(prompt).toContain('1 to 3 punchy sentences');
    expect(prompt).toContain('1 to 3 concise sentences');
    expect(prompt).toContain('built on my own time');
    expect(prompt).toContain('Google Cloud');
    expect(prompt).toContain('ONLY mention Amazon Web Services (AWS)');
    expect(prompt).toContain('Energetic, approachable LA builder');

    // Out-of-scope rules
    expect(prompt).toContain('STRICT GROUNDING & OUT-OF-SCOPE DEFLECTION RULES');
    expect(prompt).toContain('NEVER fabricate');
    expect(prompt).toContain('Politely deflect in first person');

    // Dynamically extracted career & community facts
    expect(prompt).toContain('Aug 2024');
    expect(prompt).toContain('Voice AI');
    expect(prompt).toContain('Deloitte Consulting');
    expect(prompt).toContain('AI & Data Strategy Manager');
    expect(prompt).toContain('Teradata');
    expect(prompt).toContain('Claude LA Community Ambassador');
    expect(prompt).toContain('Rooted in Resilience');
    expect(prompt).toContain('NeuralFlow');

    // Explicit Deloitte non-founder guardrail + zero founder claims near Deloitte/HCLS in KB snapshot or prompt KB section
    expect(prompt).toContain("Do NOT claim I founded or co-founded Deloitte's HCLS AI/GenAI consulting practice");
    const deloitteFounderPattern =
      /(?:co-?found|found(?:ed|er|ing))\b[^.\n]{0,80}(?:deloitte|hcls)|(?:deloitte|hcls)[^.\n]{0,80}\b(?:co-?found|found(?:ed|er|ing))/i;
    const kbSection = prompt.slice(kbIdx);
    expect(kbSection).not.toMatch(deloitteFounderPattern);

    const snapshotRaw = fs.readFileSync(FALLBACK_KNOWLEDGE_SNAPSHOT_PATH, 'utf8');
    expect(snapshotRaw).not.toMatch(deloitteFounderPattern);
    expect(snapshotRaw).not.toMatch(/tel:|mailto:|\$150M|\$40M|180%/i);
    expect(snapshotRaw).toMatch(/co-?found[^.\n]{0,60}rooted in resilience|rooted in resilience[^.\n]{0,60}co-?found/i);
  });

  it('contains zero hardcoded Evan copy when given a different persona file without directives', () => {
    const dir = makeTempDir();
    const jsonFile = path.join(dir, 'custom.json');
    fs.writeFileSync(
      jsonFile,
      JSON.stringify({
        name: 'Avery Chen',
        role: 'Climate ML Scientist',
        location: 'Denver, CO',
        bio: 'I build grid-scale solar forecasting models.',
      }),
      'utf8'
    );

    const store = new KnowledgeStore(jsonFile, path.join(dir, 'nonexistent-directives.md'));
    const parsed = store.get();
    const prompt = buildPersonaSystemInstruction(parsed);

    expect(prompt).toContain('You are Avery Chen');
    expect(prompt).toContain('grid-scale solar forecasting models');
    expect(prompt).not.toContain('CONVERSATIONAL LEAD, TONE & PRIORITY DIRECTIVES');
    expect(prompt).not.toContain('Evan Grenda');
    expect(prompt).not.toContain('Neon Christmas');
    expect(prompt).not.toContain('Google Cloud');
    expect(prompt).not.toContain('Deloitte');
  });
});
