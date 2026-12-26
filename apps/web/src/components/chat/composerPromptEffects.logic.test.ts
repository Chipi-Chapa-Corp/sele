import { describe, expect, it } from "vite-plus/test";

import { detectComposerPromptEffects } from "./composerPromptEffects.logic";

describe("detectComposerPromptEffects", () => {
  it.each([
    ["megacook", { megacook: true, swarm: false }],
    ["please MegaCook, this one", { megacook: true, swarm: false }],
    ["**megacook**", { megacook: true, swarm: false }],
    ["swarm it", { megacook: false, swarm: true }],
    ["Now SWARM\n It!", { megacook: false, swarm: true }],
    ["megacook the plan, then swarm it", { megacook: true, swarm: true }],
    ["", { megacook: false, swarm: false }],
    ["mega cook megacooking supermegacook", { megacook: false, swarm: false }],
    ["swarm item, swarmit, swarm, it", { megacook: false, swarm: false }],
  ])("detects %j", (prompt, effects) => {
    expect(detectComposerPromptEffects(prompt)).toEqual(effects);
  });
});
