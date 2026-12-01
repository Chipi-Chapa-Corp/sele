import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { expiringCodexReset } from "./expiringCodexReset";

interface Offer {
  readonly instanceId: ProviderInstanceId;
  readonly creditId: string;
  readonly key: string;
  readonly label: string;
  readonly expiresAt: number;
  readonly waitMs: number;
}

export function ExpiringCodexResetReminder() {
  const environmentId = useAtomValue(localEnvironmentIdAtom);
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  return environmentId && canManage ? (
    <LocalReminder key={environmentId} environmentId={environmentId} />
  ) : null;
}

function LocalReminder({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const [offer, setOffer] = useState<Offer | null>(null);
  const offers = useRef(new Map<string, { expiresAt: number; accepted: boolean }>());
  const pending = useRef<Offer | null>(null);
  const lastRefresh = useRef(0);
  const redeeming = useRef(false);
  const consume = useAtomCommand(serverEnvironment.consumeResetCredit, { reportFailure: false });
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: false });

  async function resolve(next: Offer, accepted: boolean) {
    if (pending.current?.key !== next.key || redeeming.current) return;
    pending.current = null;
    setOffer(null);
    offers.current.set(next.key, { expiresAt: next.expiresAt, accepted });
    if (
      !accepted ||
      next.expiresAt <= Date.now() ||
      !readEnvironmentScope(environmentId, AuthProvidersManageScope)
    )
      return;
    redeeming.current = true;
    // Pin the request to the offered credit. A manual reset or expiry can
    // change which credit the provider would otherwise choose.
    const result = await consume({
      environmentId,
      input: { instanceId: next.instanceId, creditId: next.creditId },
    }).finally(() => {
      redeeming.current = false;
    });
    if (result._tag === "Success" && result.value.outcome !== "nothingToReset") {
      offers.current.set(next.key, { expiresAt: next.expiresAt, accepted: false });
    }
  }

  const tick = useEffectEvent(() => {
    const now = Date.now();
    const providers =
      appAtomRegistry.get(serverEnvironment.providersValueAtom(environmentId)) ?? [];
    const accounts = providers.filter(
      (provider) =>
        provider.driver === "codex" &&
        provider.enabled &&
        provider.installed &&
        provider.auth.status === "authenticated",
    );
    if (accounts.length > 0 && now - lastRefresh.current >= 60_000) {
      lastRefresh.current = now;
      for (const { instanceId } of accounts) void refresh({ environmentId, input: { instanceId } });
    }
    if (pending.current || redeeming.current) return;
    for (const [key, previous] of offers.current) {
      if (previous.expiresAt <= now) offers.current.delete(key);
    }
    let next: Offer | null = null;
    for (const account of accounts) {
      if (account.usageLimits?.unavailable) continue;
      const credit = expiringCodexReset(account.usageLimits?.resetCredits, now);
      if (!credit || (next && next.expiresAt <= credit.expiresAt)) continue;
      const key = JSON.stringify([account.instanceId, credit.creditId]);
      const previous = offers.current.get(key);
      if (previous?.accepted === false) continue;
      next = {
        ...credit,
        instanceId: account.instanceId,
        key,
        label: account.displayName ?? "Codex",
      };
    }
    if (!next) return;
    pending.current = next;
    if (offers.current.get(next.key)?.accepted) void resolve(next, true);
    else setOffer(next);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the local desktop's polling timer alive while the authorized connection is mounted.
  useEffect(() => {
    tick();
    const interval = window.setInterval(tick, 15_000);
    return () => window.clearInterval(interval);
  }, []);

  const expireOffer = useEffectEvent((next: Offer) => void resolve(next, true));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the credit's deadline timer when its dialog closes or the connection is lost.
  useEffect(() => {
    if (!offer) return;
    const timer = window.setTimeout(() => expireOffer(offer), offer.waitMs);
    return () => window.clearTimeout(timer);
  }, [offer]);

  return (
    <AlertDialog
      open={offer !== null}
      onOpenChange={(open) => {
        if (!open && offer) void resolve(offer, false);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Codex reset credit expiring</T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            {offer &&
              gt(
                "The reset credit for {account} expires soon. It will be used in {seconds} seconds if you do nothing.",
                {
                  account: offer.label,
                  seconds: Math.ceil(offer.waitMs / 1_000),
                },
              )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button variant="outline" onClick={() => offer && void resolve(offer, false)}>
            <T>Cancel</T>
          </Button>
          <Button onClick={() => offer && void resolve(offer, true)}>
            <T>Use credit</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
