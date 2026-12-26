export function detectComposerPromptEffects(prompt: string) {
  return {
    megacook: /\bmegacook\b/i.test(prompt),
    swarm: /\bswarm\s+it\b/i.test(prompt),
  };
}
