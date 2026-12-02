import { describe, expect, it } from "vite-plus/test";

import { buildPrContentPrompt, buildThreadTitlePrompt } from "./textGenerationPrompts.ts";
import { normalizeCliError } from "./textGenerationUtils.ts";

describe("normalizeCliError", () => {
  it("does not expose CLI failure details in the public error message", () => {
    const result = normalizeCliError(
      "codex",
      "generateCommitMessage",
      new Error("request failed with access_token=secret-token"),
      "Failed to generate a commit message",
    );

    expect(result.detail).toBe("Failed to generate a commit message");
    expect(result.message).not.toContain("secret-token");
  });
});

describe("buildPrContentPrompt", () => {
  const change = {
    baseBranch: "main",
    headBranch: "fix/checkout",
    commitSummary: "Fix checkout",
    diffSummary: "checkout.ts | 1 +",
    diffPatch: "+return confirmation;",
    threadContext: "assistant: Tests passed. Draft written by an agent.",
  };

  it("requests only factual change bullets by default", () => {
    const { prompt } = buildPrContentPrompt(change);
    expect(prompt).toContain("flat Markdown list of short");
    expect(prompt).toContain("omit test results");
    expect(prompt).toContain("never credit any model");
    expect(prompt).not.toContain("## Summary");
    expect(prompt).not.toContain("## Testing");
  });

  it("preserves the structure of an enabled repository template", () => {
    const { prompt } = buildPrContentPrompt({
      ...change,
      changeRequestTemplate: "## Impact\n- Describe customer impact",
    });
    expect(prompt).toContain("## Impact");
    expect(prompt).toContain("keep the template's markdown structure");
    expect(prompt).not.toContain("flat Markdown list");
  });
});

describe("buildThreadTitlePrompt", () => {
  it("names the project to leave out and puts the user's instructions above the limits", () => {
    for (const previousTitle of [undefined, "Hyperdrive Config Crash"]) {
      const { prompt } = buildThreadTitlePrompt({
        message: "hyperdrive init crashes without a config",
        previousTitle,
        projectTitle: "Hyperdrive",
        instructions: "Prefix every title with the team name.",
      });
      expect(prompt).toContain('Never include the project name ("Hyperdrive")');
      expect(prompt).not.toContain("fewer than 40 characters");
      expect(prompt).toContain("Title instructions from the user:\nPrefix every title");
    }
    expect(buildThreadTitlePrompt({ message: "Fix login", instructions: " " }).prompt).toContain(
      "3-8 words, fewer than 40 characters.",
    );
  });
});
