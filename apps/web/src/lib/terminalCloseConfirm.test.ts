import { EMPTY_TERMINAL_SESSION_STATE } from "@t3tools/client-runtime/state/terminal";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { confirmMock, settingsMock, hydrateMock } = vi.hoisted(() => {
  const confirmMock = vi.fn<(message: string, options?: unknown) => Promise<boolean>>();
  return {
    confirmMock,
    settingsMock: { confirmTerminalClose: true },
    hydrateMock: vi.fn<() => Promise<void>>(),
  };
});

vi.mock("~/hooks/useSettings", () => ({
  getClientSettings: () => settingsMock,
  ensureClientSettingsHydrated: () => hydrateMock(),
}));

vi.mock("~/confirmDialog", () => ({
  requestConfirmDialog: confirmMock,
}));

import {
  confirmTerminalClose,
  isTerminalCloseConfirmPending,
  terminalIdsRequiringCloseConfirmation,
} from "./terminalCloseConfirm";

describe("terminal close confirmation", () => {
  beforeEach(() => {
    settingsMock.confirmTerminalClose = true;
    hydrateMock.mockReset();
    hydrateMock.mockResolvedValue(undefined);
    confirmMock.mockReset();
  });

  it("closes single and multiple terminals immediately when confirmation is disabled", async () => {
    const view = {} as Window;
    settingsMock.confirmTerminalClose = false;

    await expect(confirmTerminalClose(["Terminal 1"], view)).resolves.toBe(true);
    await expect(confirmTerminalClose(["Terminal 1", "Terminal 2"], view)).resolves.toBe(true);
    expect(confirmMock).not.toHaveBeenCalled();
    expect(isTerminalCloseConfirmPending(view)).toBe(false);

    settingsMock.confirmTerminalClose = true;
    confirmMock.mockResolvedValue(false);
    await expect(confirmTerminalClose(["Terminal 1"], view)).resolves.toBe(false);
    expect(confirmMock).toHaveBeenCalledOnce();
  });

  it("only requires close confirmation for terminals with an active unfinished subprocess", () => {
    const makeSession = (
      terminalId: string,
      status: "running" | "exited" | "closed",
      hasRunningSubprocess: boolean,
    ) => ({
      target: {
        environmentId: EnvironmentId.make("env-1"),
        threadId: ThreadId.make("thread-1"),
        terminalId,
      },
      state: {
        ...EMPTY_TERMINAL_SESSION_STATE,
        status,
        hasRunningSubprocess,
      },
    });

    const sessions = [
      makeSession("idle-shell", "running", false),
      makeSession("busy-proc", "running", true),
      makeSession("exited-proc", "exited", true),
    ];

    expect(terminalIdsRequiringCloseConfirmation(["idle-shell"], sessions)).toEqual([]);
    expect(terminalIdsRequiringCloseConfirmation(["exited-proc"], sessions)).toEqual([]);
    expect(terminalIdsRequiringCloseConfirmation(["missing-term"], sessions)).toEqual([]);
    expect(terminalIdsRequiringCloseConfirmation(["busy-proc"], sessions)).toEqual(["busy-proc"]);
    expect(
      terminalIdsRequiringCloseConfirmation(["idle-shell", "busy-proc", "exited-proc"], sessions),
    ).toEqual(["busy-proc"]);
    expect(terminalIdsRequiringCloseConfirmation(["idle-shell", "busy-proc"], null)).toEqual([
      "idle-shell",
      "busy-proc",
    ]);
  });
});
