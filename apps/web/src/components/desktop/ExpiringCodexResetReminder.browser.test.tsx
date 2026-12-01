import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";

const st = vi.hoisted(() => ({ consume: vi.fn(), refresh: vi.fn(), expiresAt: "" }));

vi.mock(import("../../state/primaryEnvironment"), async () => {
  const { Atom } = await import("effect/reactivity");
  return { localEnvironmentIdAtom: Atom.make("local") } as never;
});
vi.mock(
  import("../../state/session"),
  () =>
    ({
      useEnvironmentScope: () => true,
      readEnvironmentScope: () => true,
    }) as never,
);
vi.mock(
  import("../../state/server"),
  () =>
    ({
      serverEnvironment: {
        consumeResetCredit: "consume",
        refreshProviders: "refresh",
        providersValueAtom: () => ({}),
      },
    }) as never,
);
vi.mock(
  import("../../state/use-atom-command"),
  () =>
    ({
      useAtomCommand: (command: string) => (command === "consume" ? st.consume : st.refresh),
    }) as never,
);
vi.mock(
  import("../../rpc/atomRegistry"),
  () =>
    ({
      appAtomRegistry: {
        get: () => [
          {
            instanceId: "codex-work",
            driver: "codex",
            displayName: "Work",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            usageLimits: {
              resetCredits: {
                availableCount: 1,
                nextCreditId: "credit-1",
                nextExpiresAt: st.expiresAt,
              },
            },
          },
        ],
      },
    }) as never,
);

import { ExpiringCodexResetReminder } from "./ExpiringCodexResetReminder";

it.each(["timeout", "cancel", "confirm"])(
  "handles the offered reset credit (%s)",
  async (action) => {
    using _timers = fakeTimers();
    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    st.expiresAt = "2026-12-01T10:02:00.000Z";
    st.consume.mockReset().mockResolvedValue({ _tag: "Success", value: { outcome: "reset" } });
    await using _screen = await render(<ExpiringCodexResetReminder />);
    const dialog = page.getByRole("alertdialog", { name: "Codex reset credit expiring" });
    await expect.element(dialog).toBeVisible();
    expect(st.consume).not.toHaveBeenCalled();
    if (action === "cancel") await dialog.getByRole("button", { name: "Cancel" }).click();
    if (action === "confirm") {
      await dialog.getByRole("button", { name: "Use credit" }).click();
      expect(st.consume).toHaveBeenCalledTimes(1);
    }
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    if (action === "cancel") expect(st.consume).not.toHaveBeenCalled();
    else
      expect(st.consume).toHaveBeenCalledExactlyOnceWith({
        environmentId: "local",
        input: { instanceId: "codex-work", creditId: "credit-1" },
      });
  },
);
