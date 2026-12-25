import {
  RESET_CREDIT_SETTINGS,
  supportsResetCreditAutomation,
  type ResetCreditSetting,
  type ResetCreditSettingKey,
} from "@t3tools/client-runtime/state/reset-credits";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function ResetCreditSettings() {
  const { scope, connectedEnvironments } = useSettingsScope();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    !connectedEnvironments.every(({ serverConfig }) => supportsResetCreditAutomation(serverConfig))
  )
    return null;
  return RESET_CREDIT_SETTINGS.map((setting) => (
    <ResetCreditRow key={setting.key} setting={setting} />
  ));
}

function ResetCreditRow({
  setting: { key, id, title, description, choices },
}: {
  readonly setting: ResetCreditSetting;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const value = useScopedSettings((settings) => settings[key]);
  const mixed = useScopedSettingsMixed([key]);
  const updateSettings = useUpdateScopedSettings();
  const labelOf = (candidate: unknown) => {
    const choice = choices.find((option) => option.value === candidate);
    return choice ? m(choice.label) : gt`Mixed`;
  };
  return (
    <SettingsRow
      serverScoped
      settingKeys={[key]}
      {...searchableSetting(id)}
      description={m(description)}
      resetAction={
        mixed || value !== DEFAULT_SERVER_SETTINGS[key] ? (
          <SettingResetButton
            ariaLabel={gt`Reset ${{ setting: m(title) }} to default`}
            onClick={() => updateSettings({ [key]: DEFAULT_SERVER_SETTINGS[key] })}
          />
        ) : null
      }
      control={
        <Select<ServerSettings[ResetCreditSettingKey]>
          value={mixed ? null : value}
          onValueChange={(next) => {
            if (next !== null) updateSettings({ [key]: next });
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={m(title)}>
            <SelectValue>{labelOf}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {choices.map((choice) => (
              <SelectItem hideIndicator key={choice.value} value={choice.value}>
                {m(choice.label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
