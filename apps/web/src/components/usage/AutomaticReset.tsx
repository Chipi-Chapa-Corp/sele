import { useAtomValue } from "@effect/atom-react";
import { automaticResetStatus } from "@t3tools/client-runtime/state/reset-credits";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderConsumeResetCreditInput } from "@t3tools/contracts/providerUsageLimits";
import { useMessages } from "gt-react";

import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

/** What the server will do with the account's next expiring reset. */
export function AutomaticReset({
  environmentId,
  input,
  now,
}: {
  readonly environmentId: EnvironmentId;
  readonly input: ProviderConsumeResetCreditInput;
  readonly now: number;
}) {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const status = automaticResetStatus(presentations, environmentId, input, now, useMessages());
  if (status === null) return null;
  return (
    <div className="flex flex-col items-start gap-1">
      <span className="tabular-nums">{status.text}</span>
      <div className="-ms-2 flex flex-wrap">
        {status.actions.map(({ label, writes }) => (
          <Button
            key={label}
            size="xs"
            variant="ghost"
            disabled={!canManageProviders}
            onClick={() => {
              for (const write of writes) void updateSettings(write);
            }}
          >
            {label}
          </Button>
        ))}
      </div>
    </div>
  );
}
