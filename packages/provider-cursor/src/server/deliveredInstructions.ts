// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pure synchronous hashing keeps delivery records small without a runtime dependency.
import * as NodeCrypto from "node:crypto";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import type { PairedBrowser } from "@t3tools/contracts/pairedBrowser";
import {
  browserToolsAvailabilityEqual,
  normalizeBrowserToolsAvailability,
  type BrowserToolsAvailability,
} from "@t3tools/provider-core/server/mcpSession";
import {
  t3OrchestrationPrompt,
  t3PendingOrchestrationInstructions,
} from "@t3tools/provider-core/server/orchestrationInstructions";

import { CURSOR_QUESTION_INSTRUCTIONS } from "./questions.ts";

const CURSOR_BACKGROUND_WAIT_INSTRUCTIONS =
  'To wait for a background shell you started (tests, a build), call `t3_background_wait` with `taskIds: ["<shellId or pid>"]` (as strings) before you end your turn. It returns at once, and T3 wakes you when the shell exits. If it ends only after the user acts, such as approving a sign-in link you sent, also pass `needsUserAction: true`. Do not mark work you leave running, or PRs.';

/** The optional T3 tools a turn with T3's MCP server can use. */
export interface ToolAccess {
  readonly device: boolean;
  readonly browser: boolean | BrowserToolsAvailability;
}

interface NormalizedToolAccess {
  readonly device: boolean;
  readonly browser: BrowserToolsAvailability;
}

const PAIRED_BROWSER_ORDER: ReadonlyArray<PairedBrowser> = ["chrome", "opera", "firefox"];

const normalizeToolAccess = (access: ToolAccess): NormalizedToolAccess => {
  const browser = normalizeBrowserToolsAvailability(access.browser);
  return {
    device: access.device,
    browser: {
      preview: browser.preview,
      pairedBrowsers: PAIRED_BROWSER_ORDER.filter((name) => browser.pairedBrowsers.includes(name)),
      computerUse: browser.computerUse,
    },
  };
};

const instructionInput = (access: ToolAccess, delivered?: ToolAccess) => ({
  hasT3Mcp: true,
  hasDeviceTools: access.device,
  hasBrowserTools: access.browser,
  orchestrationDelivered: delivered !== undefined,
  deviceInstructionsDelivered: delivered?.device === true,
  browserInstructionsDelivered: delivered?.browser ?? false,
  // Cursor's own subagents block the turn, hold steers and restart when a run reconnects.
  nativeSubagents: false,
  providerInstructions: `${CURSOR_BACKGROUND_WAIT_INSTRUCTIONS}\n\n${CURSOR_QUESTION_INSTRUCTIONS}`,
  providerInstructionsDelivered: delivered !== undefined,
});

const withInstructions = (prompt: string, access: ToolAccess, delivered?: ToolAccess) =>
  t3OrchestrationPrompt({ prompt, ...instructionInput(access, delivered) });

interface VariantEntry extends NormalizedToolAccess {
  readonly digest: string;
}

let cachedVariants: ReadonlyArray<VariantEntry> | undefined;

const getVariants = (): ReadonlyArray<VariantEntry> => {
  if (cachedVariants !== undefined) return cachedVariants;
  const pairedSubsets: Array<ReadonlyArray<PairedBrowser>> = [[]];
  for (const name of PAIRED_BROWSER_ORDER) {
    const existing = pairedSubsets.length;
    for (let i = 0; i < existing; i++) {
      pairedSubsets.push([...pairedSubsets[i]!, name]);
    }
  }
  const entries: Array<VariantEntry> = [];
  for (const device of [false, true]) {
    for (const preview of [false, true]) {
      for (const computerUse of [false, true]) {
        for (const pairedBrowsers of pairedSubsets) {
          const browser: BrowserToolsAvailability = { preview, pairedBrowsers, computerUse };
          entries.push({
            device,
            browser,
            digest: NodeCrypto.createHash("sha256")
              .update(withInstructions("", { device, browser }))
              .digest("base64url"),
          });
        }
      }
    }
  }
  cachedVariants = entries;
  return entries;
};

/**
 * What one session's conversation was told since it started or was last compacted. T3's
 * instructions are saved on the provider thread, so a later session neither repeats them nor
 * assumes a compacted conversation still has them. Runtime notes last for this session only.
 */
export class CursorDeliveredInstructions {
  private agent: string | undefined;
  private instructions: string | undefined;
  /** Runtime notes this session delivered. */
  runtime: string | undefined;

  /** Reads the saved record once per conversation; after that this session's own record counts. */
  restore(agent: string, providerThread: OrchestrationV2ProviderThread) {
    if (this.agent === agent) return;
    const saved = providerThread.nativeMetadata?.deliveredInstructions;
    this.agent = agent;
    this.instructions = saved?.nativeThreadId === agent ? saved.instructions : undefined;
    this.runtime = undefined;
  }

  /**
   * Adds the instructions the conversation lacks. `access` is absent on a turn without T3's MCP.
   * Pass `added` to `confirm` once Cursor kept the prompt.
   */
  prepare(prompt: string, access: ToolAccess | undefined) {
    if (access === undefined) return { text: prompt, added: undefined };
    const normalized = normalizeToolAccess(access);
    const variants = getVariants();
    const variant = variants.find(
      ({ device, browser }) =>
        device === normalized.device && browserToolsAvailabilityEqual(browser, normalized.browser),
    );
    if (variant === undefined || variant.digest === this.instructions) {
      return { text: prompt, added: undefined };
    }
    const delivered = variants.find(({ digest }) => digest === this.instructions);
    return { text: withInstructions(prompt, variant, delivered), added: variant.digest };
  }

  /**
   * Every instruction, for a run that carries them in Cursor's request context in place of
   * `prepare`. Forgets what earlier prompts delivered, so `prepare` sends them all if that
   * context stops carrying them. The question tool stays when team policy blocks T3's MCP.
   * A captain has no question tool and gets no instructions here.
   */
  durable(access: ToolAccess | undefined, captain = false) {
    this.instructions = undefined;
    if (captain) return undefined;
    return access === undefined
      ? CURSOR_QUESTION_INSTRUCTIONS
      : t3PendingOrchestrationInstructions(instructionInput(access));
  }

  confirm(added: string) {
    this.instructions = added;
  }

  /** The conversation lost its instructions, so the next prompt carries them all again. */
  forget(agent: string) {
    this.agent = agent;
    this.instructions = undefined;
    this.runtime = undefined;
  }

  /** Puts this session's record on a snapshot, which may have been read before the record changed. */
  save(providerThread: OrchestrationV2ProviderThread): OrchestrationV2ProviderThread {
    const agent = providerThread.nativeThreadRef?.nativeId;
    if (agent == null || agent !== this.agent) return providerThread;
    const { deliveredInstructions: saved, ...nativeMetadata } = providerThread.nativeMetadata ?? {};
    if (this.instructions === undefined) {
      return saved === undefined ? providerThread : { ...providerThread, nativeMetadata };
    }
    return {
      ...providerThread,
      nativeMetadata: {
        ...nativeMetadata,
        deliveredInstructions: { nativeThreadId: agent, instructions: this.instructions },
      },
    };
  }
}
