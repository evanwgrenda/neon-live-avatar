import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_KNOWLEDGE_BASE_PATH } from '../src/config.js';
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

describe('Knowledge Base Parser (worldData.ts & multi-format)', () => {
  it('dynamically parses Evan Grenda facts from worldData.ts', () => {
    const parsed = loadKnowledgeBase(DEFAULT_KNOWLEDGE_BASE_PATH);

    expect(parsed.name).toBe('Evan Grenda');
    expect(parsed.location).toBe('Marina Del Rey, CA');
    expect(parsed.role).toContain('Senior GenAI Specialist');
    expect(parsed.role).toContain('AWS');
    expect(parsed.factCount).toBeGreaterThan(40);

    // Career roles
    const companies = parsed.experience.map((e) => e.company);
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

    const awsRole = parsed.experience.find((e) => e.company.includes('AWS'));
    expect(awsRole?.highlights.join(' ')).toContain('$150M');
    expect(awsRole?.highlights.join(' ')).toContain('180%');
    expect(awsRole?.highlights.join(' ')).toContain('$50M');

    const deloitteRole = parsed.experience.find((e) => e.company.includes('Deloitte'));
    expect(deloitteRole?.highlights.join(' ')).toContain('HCLS GenAI');
    expect(deloitteRole?.highlights.join(' ')).toContain('$40M');

    // Ventures & community
    const ventureNames = parsed.venturesAndCommunity.map((v) => v.name).join(' | ');
    expect(ventureNames).toContain('NeuralFlow');
    expect(ventureNames).toContain('NxtMove Now');
    expect(ventureNames).toContain('Claude Community Ambassador');
    expect(ventureNames).toContain('Rooted in Resilience');

    // Metrics, education, skills, links
    expect(parsed.metrics.map((m) => m.value)).toEqual(
      expect.arrayContaining(['180%', '$150M', '$50M+', '$40M'])
    );
    expect(parsed.education.map((e) => e.school)).toEqual(
      expect.arrayContaining([
        "Saint Joseph's University",
        'Auburn University',
        'University of South Carolina',
      ])
    );
    expect(parsed.skills.length).toBeGreaterThanOrEqual(3);
    expect(parsed.links.some((l) => l.url.includes('linkedin.com/in/evan-grenda'))).toBe(true);
    // Personal phone tel: links are filtered out of public avatar readout
    expect(parsed.links.some((l) => l.url.startsWith('tel:'))).toBe(false);
  });

  it('auto-reloads updated .ts knowledge files without hardcoded stale copy', async () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'persona.ts');

    fs.writeFileSync(
      file,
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

    const store = new KnowledgeStore(file);
    const first = store.get();
    expect(first.name).toBe('Maya Lin');
    expect(first.role).toBe('Principal Robotics Architect');
    expect(first.metrics[0]?.value).toBe('12ms');

    // Ensure mtime/size changes noticeably
    await new Promise((r) => setTimeout(r, 25));
    fs.writeFileSync(
      file,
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

describe('Persona System Prompt Grounding & Out-of-Scope Deflection', () => {
  it('builds a strict first-person prompt grounded in Evan Grenda facts with out-of-scope rules', () => {
    const parsed = loadKnowledgeBase(DEFAULT_KNOWLEDGE_BASE_PATH);
    const prompt = buildPersonaSystemInstruction(parsed);

    expect(prompt).toContain('You are Evan Grenda, speaking live in first person');
    expect(prompt).toContain('STRICT GROUNDING & OUT-OF-SCOPE DEFLECTION RULES');
    expect(prompt).toContain('NEVER fabricate');
    expect(prompt).toContain('Politely deflect in first person');

    // Verified dynamically extracted resume facts
    expect(prompt).toContain('Amazon Web Services (AWS)');
    expect(prompt).toContain('$150M');
    expect(prompt).toContain('Deloitte Consulting');
    expect(prompt).toContain('$40M');
    expect(prompt).toContain('Teradata');
    expect(prompt).toContain('NeuralFlow');
    expect(prompt).toContain('NxtMove Now');
    expect(prompt).toContain('Rooted in Resilience');
    expect(prompt).toContain('Claude Community Ambassador');
  });

  it('contains zero hardcoded Evan copy when given a different persona file', () => {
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

    const parsed = loadKnowledgeBase(jsonFile);
    const prompt = buildPersonaSystemInstruction(parsed);

    expect(prompt).toContain('You are Avery Chen');
    expect(prompt).toContain('grid-scale solar forecasting models');
    expect(prompt).not.toContain('Evan Grenda');
    expect(prompt).not.toContain('Deloitte');
  });
});
