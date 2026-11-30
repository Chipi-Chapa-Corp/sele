import {
  AuthProvidersManageScope,
  ProviderDriverKind,
  type ProviderInstanceId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ChevronsUpDownIcon, PlusIcon, SettingsIcon } from "lucide-react";
import { lazy, Suspense, use, useState } from "react";
import { createPortal } from "react-dom";

import type { AppModelOption } from "../../modelSelection";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import { useEnvironmentScope } from "../../state/session";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SidebarCodexAccountHost } from "./sidebarCodexAccountHost";

const CODEX = ProviderDriverKind.make("codex");
const AddAccountDialog = lazy(() =>
  import("../settings/CodexSetupSection").then(({ AddManagedCodexAccountDialog }) => ({
    default: AddManagedCodexAccountDialog,
  })),
);

interface SidebarCodexAccountsProps {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly activeInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  readonly disabled: boolean;
  readonly lockedProvider: ProviderDriverKind | null;
  readonly lockedContinuationGroupKey: string | null;
  readonly getModelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
  readonly onSelect: (
    instanceId: ProviderInstanceId,
    model: string,
    options?: { focusComposer?: boolean },
  ) => void;
}

// The composer owns the pick for this thread; the sidebar only hosts its control.
export function SidebarCodexAccounts(props: SidebarCodexAccountsProps) {
  const host = use(SidebarCodexAccountHost);
  return host ? createPortal(<CodexAccountMenu {...props} />, host) : null;
}

function CodexAccountMenu({
  environmentId,
  entries,
  activeInstanceId,
  model,
  modelOptionsByInstance,
  disabled,
  lockedProvider,
  lockedContinuationGroupKey,
  getModelDisabledReason,
  onSelect,
}: SidebarCodexAccountsProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const [adding, setAdding] = useState(false);
  const accounts = entries.filter((entry) => entry.driverKind === CODEX && entry.enabled);
  const active = accounts.find((entry) => entry.instanceId === activeInstanceId);
  if (accounts.length === 0 && !canManage) return null;

  const choices = accounts.map((entry) => {
    const models = modelOptionsByInstance
      .get(entry.instanceId)
      ?.filter((option) => !option.isUnavailable);
    const nextModel =
      (active && models?.find((option) => option.slug === model)) ||
      models?.find((option) => option.isDefault) ||
      models?.[0];
    const locked =
      (lockedProvider !== null && lockedProvider !== CODEX) ||
      (lockedContinuationGroupKey !== null &&
        entry.continuationGroupKey !== lockedContinuationGroupKey);
    const reason =
      !isProviderInstancePickerReady(entry) || !nextModel
        ? gt("Unavailable", { $context: "Codex account is unavailable" })
        : (getModelDisabledReason(entry.instanceId, nextModel.slug) ??
          (locked ? gt("Start a new chat to switch providers") : null));
    return { entry, model: nextModel?.slug, reason };
  });

  const label = active?.displayName ?? gt("Codex account");
  return (
    <div className="px-2 pb-1">
      <Menu>
        <MenuTrigger
          render={<Button variant="ghost-muted" size="sm" />}
          aria-label={
            active && label !== "Codex"
              ? gt("{account}, Codex account", { account: label })
              : gt("Codex account")
          }
          className="min-h-8 w-full justify-start"
        >
          <ProviderInstanceIcon
            driverKind={CODEX}
            displayName={label}
            accentColor={active?.accentColor}
            size="compact"
          />
          <span className="min-w-0 flex-1 truncate text-left">{label}</span>
          <ChevronsUpDownIcon aria-hidden className="size-3.5 shrink-0" />
        </MenuTrigger>
        <MenuPopup side="top" align="start" className="w-[var(--anchor-width)]">
          <MenuRadioGroup
            value={active?.instanceId ?? ""}
            onValueChange={(value) => {
              const choice = choices.find(({ entry }) => entry.instanceId === value);
              if (disabled || !choice?.model || choice.reason) return;
              onSelect(choice.entry.instanceId, choice.model, { focusComposer: false });
            }}
          >
            {choices.map(({ entry, reason }) => (
              <MenuRadioItem
                key={entry.instanceId}
                value={entry.instanceId}
                disabled={disabled || reason !== null}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <ProviderInstanceIcon
                    driverKind={CODEX}
                    displayName={entry.displayName}
                    size="compact"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{entry.displayName}</span>
                    {reason || entry.snapshot.auth.email ? (
                      <span className="block truncate text-xs text-muted-foreground">
                        {reason ?? entry.snapshot.auth.email}
                      </span>
                    ) : null}
                  </span>
                  <MenuRadioItemIndicator />
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
          {canManage && (
            <>
              {choices.length > 0 ? <MenuSeparator /> : null}
              <MenuItem onClick={() => setAdding(true)}>
                <PlusIcon aria-hidden />
                {gt("Add ChatGPT account")}
              </MenuItem>
              <MenuItem
                onClick={() =>
                  void navigate({ to: "/settings/providers", search: { environmentId } })
                }
              >
                <SettingsIcon aria-hidden />
                {gt("Manage providers")}
              </MenuItem>
            </>
          )}
        </MenuPopup>
      </Menu>
      {adding ? (
        <Suspense fallback={null}>
          <AddAccountDialog environmentId={environmentId} onClose={() => setAdding(false)} />
        </Suspense>
      ) : null}
    </div>
  );
}
