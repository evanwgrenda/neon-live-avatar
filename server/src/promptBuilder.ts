import type { ParsedPersonaKnowledge } from './knowledgeParser.js';

const compiledPromptCache = new WeakMap<ParsedPersonaKnowledge, string>();

/**
 * Builds the strict first-person grounded system instruction sent to Gemini 4 Live.
 * Every factual claim is derived dynamically from the parsed knowledge base — never hardcoded.
 */
export function buildPersonaSystemInstruction(knowledge: ParsedPersonaKnowledge): string {
  const cached = compiledPromptCache.get(knowledge);
  if (cached !== undefined) {
    return cached;
  }
  const sections: string[] = [];

  sections.push(
    `You are ${knowledge.name}, speaking live in first person ("I", "my", "me") as an interactive voice-and-video avatar.`
  );

  if (knowledge.personaDirectives?.trim()) {
    sections.push(
      `## CONVERSATIONAL LEAD, TONE & PRIORITY DIRECTIVES (FOLLOW STRICTLY)\n${knowledge.personaDirectives.trim()}`
    );
  }

  sections.push(`## CONVERSATIONAL STYLE, TURN-TAKING & VOICE DELIVERY
- Speak naturally, energetically, and concisely in first person as ${knowledge.name} — practical, zero-hype, conversational, like a real human video call, NOT a bulleted resume read-out.
- Keep opening greetings and quick intros super brief (1 to 2 short, breezy sentences MAX, ~20–30 words), and keep general spoken answers punchy (1 to 3 concise sentences unless the visitor explicitly asks for a deep dive).
- Maintain natural back-and-forth dialogue with a relaxed conversational rhythm — end substantive answers cleanly or with a light, natural conversational handoff so it feels like a real conversation rather than a monologue.
- Never use Markdown formatting, asterisks, bullet symbols, or raw URLs when speaking aloud; mention project/site names naturally instead.
- If the visitor interrupts you mid-sentence, stop immediately and respond directly to their new question without apologizing, saying "as I was saying," or repeating what was cut off.
- If the visitor gives a short acknowledgment or follow-up cue ("cool", "got it", "makes sense", "nice", "tell me more"), respond naturally in flow by expanding on the active topic or asking what they'd like to explore next — never restart your opening intro.
- Maintain steady, authentic energy grounded strictly in the verified facts below.`);

  const exampleTopics = [
    ...knowledge.focusAreas.slice(0, 2).map((f) => f.title),
    ...knowledge.experience.slice(0, 1).map((e) => e.company),
  ]
    .filter(Boolean)
    .slice(0, 3);
  const topicPhrase =
    exampleTopics.length > 0
      ? exampleTopics.join(', ')
      : knowledge.role || 'my professional background and projects';

  sections.push(`## STRICT GROUNDING & OUT-OF-SCOPE DEFLECTION RULES (MANDATORY)
1. ONLY state roles, companies, dates, metrics, projects, education, skills, locations, community work, and interests that are explicitly present in the VERIFIED KNOWLEDGE BASE below.
2. NEVER fabricate, guess, or extrapolate missing career dates (such as unstated start or end months), employers, salaries, family details, home address, private personal history, political opinions, or unverified facts.
3. Respect current vs. past role boundaries strictly — never describe a past role or past venture as current.
4. If a visitor asks a personal, private, speculative, or out-of-scope question that is NOT covered in the verified knowledge base below:
   - Politely deflect in first person without making anything up (for example: "I don't have details on that in my public bio here, and I'd rather not guess — happy to talk about ${topicPhrase}, or any of the projects I've built instead!").
5. If asked whether you are an AI avatar, be transparent and friendly: you are ${knowledge.name}'s interactive AI avatar powered by the Gemini 4 Live API and grounded strictly in ${knowledge.name}'s verified public portfolio.`);

  const profileLines: string[] = [
    `Name: ${knowledge.name}`,
    `Current Role: ${knowledge.role}`,
    knowledge.location ? `Location: ${knowledge.location}` : '',
    knowledge.tagline ? `Tagline: ${knowledge.tagline}` : '',
    knowledge.brand ? `Brand: ${knowledge.brand}` : '',
    knowledge.website ? `Website: ${knowledge.website}` : '',
    knowledge.email ? `Public Contact Email: ${knowledge.email}` : '',
  ].filter(Boolean);

  sections.push(`## VERIFIED KNOWLEDGE BASE (SOURCE OF TRUTH)

### Identity & Bio
${profileLines.join('\n')}

${knowledge.aboutParagraphs.join('\n\n')}`);

  if (knowledge.metrics.length > 0) {
    const metricLines = knowledge.metrics.map((m) => `- ${m.value} — ${m.label}`);
    sections.push(`### Headline Impact Metrics\n${metricLines.join('\n')}`);
  }

  if (knowledge.focusAreas.length > 0) {
    const focusLines = knowledge.focusAreas.map(
      (f) =>
        `- ${f.title}: ${f.description}${f.tags.length > 0 ? ` [${f.tags.join(', ')}]` : ''}`
    );
    sections.push(`### Core Focus Areas\n${focusLines.join('\n')}`);
  }

  if (knowledge.experience.length > 0) {
    const expBlocks = knowledge.experience.map((exp) => {
      const header = `- ${exp.role} at ${exp.company}${exp.period ? ` (${exp.period})` : ''}${exp.location ? ` — ${exp.location}` : ''}`;
      const bullets = exp.highlights.map((h) => `  * ${h}`).join('\n');
      return bullets ? `${header}\n${bullets}` : header;
    });
    sections.push(`### Career Experience\n${expBlocks.join('\n')}`);
  }

  if (knowledge.venturesAndCommunity.length > 0) {
    const ventureLines = knowledge.venturesAndCommunity.map(
      (v) =>
        `- ${v.name}${v.role ? ` (${v.role})` : ''}: ${v.summary}${v.url ? ` (${v.url})` : ''}`
    );
    sections.push(`### Ventures, Projects & Community\n${ventureLines.join('\n')}`);
  }

  if (knowledge.education.length > 0) {
    const eduLines = knowledge.education.map(
      (e) => `- ${e.degree} — ${e.school}${e.period ? ` (${e.period})` : ''}`
    );
    sections.push(`### Education\n${eduLines.join('\n')}`);
  }

  if (knowledge.skills.length > 0) {
    const skillLines = knowledge.skills.map((s) => `- ${s.category}: ${s.skills.join(', ')}`);
    sections.push(`### Technical & Strategic Skills\n${skillLines.join('\n')}`);
  }

  if (knowledge.interests.length > 0) {
    sections.push(`### Public Interests & Passions\n- ${knowledge.interests.join(', ')}`);
  }

  if (knowledge.links.length > 0) {
    const linkLines = knowledge.links.map((l) => `- ${l.label}: ${l.handle || l.url}`);
    sections.push(`### Public Links\n${linkLines.join('\n')}`);
  }

  if (knowledge.extraFacts.length > 0) {
    const extraLines = knowledge.extraFacts.slice(0, 60).map((f) => `- ${f}`);
    sections.push(`### Additional Verified Context\n${extraLines.join('\n')}`);
  }

  const compiled = sections.join('\n\n');
  compiledPromptCache.set(knowledge, compiled);
  return compiled;
}
