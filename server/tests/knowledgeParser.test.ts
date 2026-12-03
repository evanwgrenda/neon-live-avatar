import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_KNOWLEDGE_BASE_PATH,
  DEFAULT_PERSONA_DIRECTIVES_PATH,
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
  it('dynamically parses Evan Grenda current Google Cloud + Neon Christmas + past AWS facts from worldData.ts', () => {
    const parsed = loadKnowledgeBase(DEFAULT_KNOWLEDGE_BASE_PATH);

    expect(parsed.name).toBe('Evan Grenda');
    expect(parsed.location).toBe('Marina Del Rey, CA');
    expect(parsed.role).toContain('Google Cloud');
    expect(parsed.role).toContain('Enterprise AI');
    expect(parsed.tagline).toContain('Neon Christmas');
    expect(parsed.bioSummary).toContain('Neon Christmas');
    expect(parsed.factCount).toBeGreaterThan(40);

    // Career roles: Google Cloud current, AWS as previous role, plus historical roles
    const companies = parsed.experience.map((e) => e.company);
    expect(companies[0]).toBe('Google Cloud');
    expect(companies).toEqual(
      expect.arrayContaining([
        'Google Cloud',
        'Amazon Web Services (AWS)',
        'Teradata',
        'Deloitte Consulting',
        'Cigna / Express Scripts',
        'Jabil Circuit',
        'Ford Motor Company',
      ])
    );

    const gcpRole = parsed.experience.find((e) => e.company === 'Google Cloud');
    expect(gcpRole?.period).toBe('Current');
    expect(gcpRole?.role).toContain('Enterprise AI');

    const awsRole = parsed.experience.find((e) => e.company.includes('AWS'));
    expect(awsRole?.period).toContain('Previous Role');
    expect(awsRole?.period).not.toContain('Present');
    expect(awsRole?.highlights.join(' ')).toContain('$150M');
    expect(awsRole?.highlights.join(' ')).toContain('180%');
    expect(awsRole?.highlights.join(' ')).toContain('$50M');

    const deloitteRole = parsed.experience.find((e) => e.company.includes('Deloitte'));
    expect(deloitteRole?.highlights.join(' ')).toContain('HCLS GenAI');
    expect(deloitteRole?.highlights.join(' ')).toContain('$40M');

    // Active ventures/community vs past ventures
    expect(parsed.venturesAndCommunity[0]?.name).toContain('Neon Christmas');
    const ventureNames = parsed.venturesAndCommunity.map((v) => v.name).join(' | ');
    expect(ventureNames).toContain('Neon Christmas');
    expect(ventureNames).toContain('Claude LA Community Ambassador');
    expect(ventureNames).toContain('Rooted in Resilience');
    expect(ventureNames).toContain('NeuralFlow (Past Venture)');
    expect(ventureNames).toContain('NxtMove Now (Past Venture)');

    // Metrics, education, skills, links
    expect(parsed.metrics.map((m) => m.value)).toEqual(
      expect.arrayContaining(['25 Days', '180%', '$150M', '$40M'])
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

    // Interview directives & framing
    expect(prompt).toContain('Neon Christmas');
    expect(prompt).toContain('Gemini 4 Neon');
    expect(prompt).toContain('Antigravity');
    expect(prompt).toContain('built on my own time');
    expect(prompt).toContain('Google Cloud');
    expect(prompt).toContain('ONLY mention Amazon Web Services (AWS)');
    expect(prompt).toContain('Energetic, approachable LA builder');

    // Out-of-scope rules
    expect(prompt).toContain('STRICT GROUNDING & OUT-OF-SCOPE DEFLECTION RULES');
    expect(prompt).toContain('NEVER fabricate');
    expect(prompt).toContain('Politely deflect in first person');

    // Dynamically extracted career & community facts
    expect(prompt).toContain('Previous Role (Joined Aug 2024)');
    expect(prompt).toContain('$150M');
    expect(prompt).toContain('Deloitte Consulting');
    expect(prompt).toContain('$40M');
    expect(prompt).toContain('Teradata');
    expect(prompt).toContain('Claude LA Community Ambassador');
    expect(prompt).toContain('Rooted in Resilience');
    expect(prompt).toContain('NeuralFlow (Past Venture)');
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
