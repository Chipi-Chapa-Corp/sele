import {
  automaticResetPlans,
  isResetSpent,
  keepResetWrites,
  type AutomaticResetPlan,
} from "@t3tools/client-runtime/state/reset-credits";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  RESET_CREDIT_OUTCOME_TEXT,
  resetCreditFailureText,
} from "@t3tools/client-runtime/state/usage";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { msg } from "gt-react";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { getClientSettings } from "../../hooks/useSettings";
import type { MessageResolver } from "../../i18n/messages";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { hasDesktopNotifications } from "../../threadNotifications";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { stackedThreadToast, toastManager } from "../ui/toast";

const TICK_MS = 15_000;
const ANNOUNCE_AHEAD_MS = 60 * 60_000;

type ToastId = ReturnType<typeof toastManager.add>;

/** Announces each automatic reset up to an hour ahead, and reports resets the server used. */
export function startAutomaticResetNotifications(
  registry: AtomRegistry.AtomRegistry,
  m: MessageResolver,
): () => void {
  const presentationsAtom = environmentPresentations.presentationsWithProvidersAtom;
  const watched = new Map<string, AutomaticResetPlan>();
  const announcements = new Map<string, ToastId>();
  /** Resets the user already decided on here. */
  const settled = new Set<string>();

  const forget = (key: string) => {
    watched.delete(key);
    const toastId = announcements.get(key);
    if (toastId === undefined) return;
    announcements.delete(key);
    toastManager.close(toastId);
  };

  const notifyUnfocused = (title: string, body: string, tag: string) => {
    if (
      (document.visibilityState === "visible" && document.hasFocus()) ||
      !hasDesktopNotifications(getClientSettings().notificationMode) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    try {
      const notification = new Notification(title, { body, tag, silent: true });
      notification.addEventListener("click", () => {
        notification.close();
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const redeem = async ({ environmentId, holder, creditId }: AutomaticResetPlan) => {
    const result = await runAtomCommand(
      registry,
      serverEnvironment.consumeResetCredit,
      { environmentId, input: { ...holder.input, creditId } },
      { reportFailure: false },
    );
    if (result._tag === "Success") {
      toastManager.add({
        type: result.value.outcome === "reset" ? "success" : "info",
        title: result.value.warning ?? m(RESET_CREDIT_OUTCOME_TEXT[result.value.outcome]),
        data: { hideCopyButton: true },
      });
      return;
    }
    toastManager.add({ type: "error", title: resetCreditFailureText(result, m) });
  };

  const accountName = ({ holder: { driver } }: AutomaticResetPlan) =>
    providerClients.get(driver)?.label ?? driver;

  const announce = (key: string, plan: AutomaticResetPlan, now: number) => {
    const { timestampFormat } = getClientSettings();
    const at = (ms: number) =>
      formatUpcomingTimestamp(new Date(ms).toISOString(), timestampFormat, now, undefined, m);
    const title = m(msg`${{ provider: accountName(plan) }} reset expires soon`);
    const description =
      plan.redeemAtMs > now
        ? m(
            msg`It will be used automatically at ${{ time: at(plan.redeemAtMs) }}. It expires at ${{ expiry: at(plan.expiresAtMs) }}.`,
          )
        : m(
            msg`It will be used automatically before it expires at ${{ expiry: at(plan.expiresAtMs) }}.`,
          );
    const settle = () => {
      settled.add(key);
      forget(key);
    };
    announcements.set(
      key,
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title,
          description,
          timeout: 0,
          actionProps: {
            children: m(
              msg({ context: "button that redeems a reset credit immediately" })`Use now`,
            ),
            onClick: () => {
              settle();
              void redeem(plan);
            },
          },
          data: {
            hideCopyButton: true,
            secondaryActionProps: {
              children: m(msg("Don't use")),
              onClick: () => {
                settle();
                for (const write of keepResetWrites(registry.get(presentationsAtom), plan)) {
                  void runAtomCommand(registry, serverEnvironment.updateSettings, write);
                }
              },
            },
          },
        }),
      ),
    );
    notifyUnfocused(title, description, `reset:${key}`);
  };

  const report = (key: string, plan: AutomaticResetPlan, spent: boolean) => {
    forget(key);
    settled.add(key);
    const provider = accountName(plan);
    const title = spent
      ? m(msg`${{ provider }} reset used`)
      : m(msg`${{ provider }} reset expired unused`);
    const description = spent
      ? m(msg("Your usage limits were refilled with a banked reset."))
      : m(msg("There was no usage to clear, or the reset could not be used."));
    toastManager.add({
      type: spent ? "success" : "warning",
      title,
      description,
      data: { hideCopyButton: true },
    });
    notifyUnfocused(title, description, `reset:${key}`);
  };

  const tick = () => {
    const now = Date.now();
    const presentations = registry.get(presentationsAtom);
    const plans = new Map(
      [...automaticResetPlans(presentations, now)].map(
        ([account, plan]): [string, AutomaticResetPlan] => [
          `${account}/${plan.creditId}/${plan.redeemAtMs}`,
          plan,
        ],
      ),
    );
    for (const [key, plan] of watched) {
      const spent = isResetSpent(presentations, plan);
      const sinceExpiry = now - plan.expiresAtMs;
      if (spent === true && sinceExpiry < 0) report(key, plan, true);
      // After sleep the balance may be older than the expiry, so it cannot tell unused from used.
      else if (
        spent === false &&
        announcements.has(key) &&
        sinceExpiry >= 0 &&
        sinceExpiry < 2 * TICK_MS
      )
        report(key, plan, false);
      // Its outcome is unknown, or it was kept elsewhere or by changed settings.
      else if (sinceExpiry >= 0 || (spent === false && !plans.has(key))) forget(key);
    }
    for (const [key, plan] of plans) {
      if (settled.has(key) || !readEnvironmentScope(plan.environmentId, AuthProvidersManageScope)) {
        continue;
      }
      watched.set(key, plan);
      if (plan.redeemAtMs - now <= ANNOUNCE_AHEAD_MS && !announcements.has(key)) {
        announce(key, plan, now);
      }
    }
  };

  const unsubscribe = registry.subscribe(presentationsAtom, tick, { immediate: true });
  const timer = setInterval(tick, TICK_MS);
  return () => {
    clearInterval(timer);
    unsubscribe();
    for (const key of watched.keys()) forget(key);
  };
}
