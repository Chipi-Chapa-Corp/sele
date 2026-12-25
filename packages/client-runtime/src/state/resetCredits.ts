import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderConsumeResetCreditInput } from "@t3tools/contracts/providerUsageLimits";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  keptCreditKey,
  plannedReset,
  resetHolderOf,
  type PlannedReset,
} from "@t3tools/shared/resetCreditAutomation";
import { collectResetCreditHolders, type ResetCreditHolder } from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { msg, type M, type Msg } from "gt-i18n";

export type ResetCreditSettingKey =
  | "resetCreditLeadMinutes"
  | "resetCreditMinimumUsedPercent"
  | "resetCreditWhenLimited"
  | "resetCreditFable";

export interface ResetCreditSetting {
  readonly key: ResetCreditSettingKey;
  readonly id:
    | "reset-credit-lead-time"
    | "reset-credit-minimum-used"
    | "reset-credit-when-limited"
    | "reset-credit-fable";
  readonly title: string | Msg;
  readonly description: string | Msg;
  readonly choices: ReadonlyArray<{
    readonly value: ServerSettings[ResetCreditSettingKey];
    readonly label: string | Msg;
  }>;
}

const setting = <K extends ResetCreditSettingKey>(
  definition: Omit<ResetCreditSetting, "key" | "choices"> & {
    readonly key: K;
    readonly choices: ReadonlyArray<{
      readonly value: ServerSettings[K];
      readonly label: string | Msg;
    }>;
  },
): ResetCreditSetting => definition;

export const RESET_CREDIT_SETTINGS: ReadonlyArray<ResetCreditSetting> = [
  setting({
    key: "resetCreditLeadMinutes",
    id: "reset-credit-lead-time",
    title: msg("Use expiring resets"),
    description: msg(
      "Use a banked Codex or Claude reset shortly before it expires. The server must be running at that time.",
    ),
    choices: [
      { value: 0, label: msg({ context: "expiring resets are not used" })`Never` },
      { value: 5, label: msg("5 minutes before") },
      { value: 10, label: msg("10 minutes before") },
      { value: 30, label: msg("30 minutes before") },
      { value: 60, label: msg("1 hour before") },
    ],
  }),
  setting({
    key: "resetCreditMinimumUsedPercent",
    id: "reset-credit-minimum-used",
    title: msg("Least usage worth a reset"),
    description: msg(
      "Below this, an expiring reset waits until its last 2 minutes and is then used for any usage.",
    ),
    choices: [
      { value: 0, label: msg("Any usage") },
      { value: 5, label: msg("5% used") },
      { value: 25, label: msg("25% used") },
      { value: 50, label: msg("50% used") },
    ],
  }),
  setting({
    key: "resetCreditWhenLimited",
    id: "reset-credit-when-limited",
    title: msg("Use a reset at a limit"),
    description: msg(
      "Use a banked reset when a limit runs out, unless it refills within 30 minutes. With auto-resume on, blocked threads then continue.",
    ),
    choices: [
      { value: "never", label: msg({ context: "resets are not used at a limit" })`Never` },
      { value: "weekly", label: msg("Weekly limit only") },
      { value: "any", label: msg("Any limit") },
    ],
  }),
  setting({
    key: "resetCreditFable",
    id: "reset-credit-fable",
    title: msg("Fable resets"),
    description: msg("When Claude resets that refill only Fable may be used automatically."),
    choices: [
      { value: "expiring", label: msg("Only before they expire") },
      { value: "same", label: msg("Like other resets") },
      { value: "never", label: msg({ context: "Fable resets are not used" })`Never` },
    ],
  }),
];

type ResetConfig = Pick<ServerConfig, "providers" | "usageLimitSources" | "settings"> & {
  readonly environment: Pick<ServerConfig["environment"], "capabilities">;
};
type ResetPresentations = ReadonlyMap<EnvironmentId, { readonly serverConfig: ResetConfig | null }>;

export interface AutomaticResetPlan extends PlannedReset {
  readonly environmentId: EnvironmentId;
  readonly holder: ResetCreditHolder;
  readonly label: string | null;
  readonly availableCount: number;
}

export interface KeptResetsWrite {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly patch: { readonly resetCreditsKept: ReadonlyArray<string> } };
}

export const supportsResetCreditAutomation = (config: Pick<ResetConfig, "environment"> | null) =>
  config?.environment.capabilities.resetCreditAutomation === true;

const holdersOf = (config: ResetConfig | null) =>
  config !== null && supportsResetCreditAutomation(config)
    ? collectResetCreditHolders(config.providers, config.usageLimitSources ?? [])
    : [];

const creditOf = (
  { availableCount, nextCreditId, options }: ResetCreditHolder["limits"]["resetCredits"],
  creditId: string,
) =>
  options?.find((option) => option.creditId === creditId) ??
  (nextCreditId === creditId ? { label: null, availableCount } : undefined);

function planFor(
  environmentId: EnvironmentId,
  holder: ResetCreditHolder,
  settings: ServerSettings,
  now: number,
): AutomaticResetPlan | null {
  const plan = plannedReset(holder, settings, now);
  const credit = plan && creditOf(holder.limits.resetCredits, plan.creditId);
  if (!plan || !credit) return null;
  return {
    ...plan,
    environmentId,
    holder,
    label: credit.label,
    availableCount: credit.availableCount,
  };
}

/** The next automatic reset of each account, however many logins and environments report it. */
export function automaticResetPlans(
  presentations: ResetPresentations,
  now: number,
): ReadonlyMap<string, AutomaticResetPlan> {
  const plans = new Map<string, AutomaticResetPlan>();
  for (const [environmentId, { serverConfig }] of presentations) {
    if (serverConfig === null) continue;
    for (const holder of holdersOf(serverConfig)) {
      const plan = planFor(environmentId, holder, serverConfig.settings, now);
      if (plan === null) continue;
      const key = isSharedAccount(holder)
        ? holder.accountKey
        : `${environmentId}/${holder.accountKey}`;
      const earlier = plans.get(key);
      if (!earlier || plan.redeemAtMs < earlier.redeemAtMs) plans.set(key, plan);
    }
  }
  return plans;
}

/**
 * Whether a planned reset was spent since the plan was made. Null while its account's balance is
 * unknown, or when the reset is gone but cleared no usage, as one paused by the provider is.
 */
export function isResetSpent(
  presentations: ResetPresentations,
  { environmentId, holder, creditId, availableCount }: AutomaticResetPlan,
): boolean | null {
  const config = presentations.get(environmentId)?.serverConfig;
  const { input } = holder;
  const limits =
    "instanceId" in input
      ? config?.providers.find((provider) => provider.instanceId === input.instanceId)?.usageLimits
      : config?.usageLimitSources
          ?.find((source) => source.id === input.sourceId)
          ?.accounts.find((account) => account.id === input.accountId)?.usageLimits;
  if (!limits?.resetCredits || limits.unavailable !== undefined) return null;
  const credit = creditOf(limits.resetCredits, creditId);
  if (credit !== undefined && credit.availableCount >= availableCount) return false;
  const usedBefore = new Map(holder.limits.windows.map(({ id, usedPercent }) => [id, usedPercent]));
  return limits.windows.some(({ id, usedPercent }) => usedPercent < (usedBefore.get(id) ?? 0))
    ? true
    : null;
}

// Accounts without a readable identity use ids that mean something only on their own server.
const isSharedAccount = ({ accountKey, driver }: ResetCreditHolder) =>
  accountKey.startsWith(`${driver}:`);

/** Every server signed in to the account would use its resets, so a choice goes to all of them. */
function keptResetsWrites(
  presentations: ResetPresentations,
  environmentId: EnvironmentId,
  holder: ResetCreditHolder,
  next: (kept: ReadonlyArray<string>) => ReadonlyArray<string>,
): ReadonlyArray<KeptResetsWrite> {
  return [...presentations].flatMap(([id, { serverConfig }]) =>
    serverConfig !== null &&
    (id === environmentId || isSharedAccount(holder)) &&
    holdersOf(serverConfig).some(({ accountKey }) => accountKey === holder.accountKey)
      ? [
          {
            environmentId: id,
            input: { patch: { resetCreditsKept: next(serverConfig.settings.resetCreditsKept) } },
          },
        ]
      : [],
  );
}

export const keepResetWrites = (presentations: ResetPresentations, plan: AutomaticResetPlan) => {
  const key = keptCreditKey(plan.holder.accountKey, plan.creditId);
  return keptResetsWrites(presentations, plan.environmentId, plan.holder, (kept) => [
    ...kept.filter((entry) => entry !== key),
    key,
  ]);
};

export interface AutomaticResetStatus {
  readonly text: string;
  readonly actions: ReadonlyArray<{
    readonly label: string;
    readonly writes: ReadonlyArray<KeptResetsWrite>;
  }>;
}

/** What the server will do with an account's next expiring reset, and the ways to change it. */
export function automaticResetStatus(
  presentations: ResetPresentations,
  environmentId: EnvironmentId,
  input: ProviderConsumeResetCreditInput,
  now: number,
  resolve: M,
): AutomaticResetStatus | null {
  const config = presentations.get(environmentId)?.serverConfig ?? null;
  const holder = resetHolderOf(holdersOf(config), input);
  if (config === null || holder === undefined) return null;
  const withoutAccount = (kept: ReadonlyArray<string>) =>
    kept.filter(
      (entry) => entry !== holder.accountKey && !entry.startsWith(`${holder.accountKey}/`),
    );
  const kept = config.settings.resetCreditsKept;
  const unkept = withoutAccount(kept);
  const release = keptResetsWrites(presentations, environmentId, holder, withoutAccount);
  const plan = planFor(environmentId, holder, config.settings, now);
  if (plan) {
    const reset = plan.label ?? resolve(msg("Reset credit"));
    return {
      text:
        plan.redeemAtMs > now
          ? resolve(
              msg`${{ reset }}: used automatically in ${{ time: formatDuration(plan.redeemAtMs - now, resolve) }}`,
            )
          : resolve(msg`${{ reset }}: used automatically before it expires`),
      actions: [
        { label: resolve(msg("Keep this one")), writes: keepResetWrites(presentations, plan) },
        {
          label: resolve(msg("Off for this account")),
          writes: keptResetsWrites(presentations, environmentId, holder, (kept) => [
            ...withoutAccount(kept),
            holder.accountKey,
          ]),
        },
        ...(unkept.length < kept.length
          ? [{ label: resolve(msg("Use kept ones too")), writes: release }]
          : []),
      ],
    };
  }
  if (!planFor(environmentId, holder, { ...config.settings, resetCreditsKept: unkept }, now)) {
    return null;
  }
  return {
    text: kept.includes(holder.accountKey)
      ? resolve(msg("Resets are not used automatically for this account."))
      : resolve(msg("The next reset is kept and will expire unless you use it.")),
    actions: [{ label: resolve(msg("Use automatically")), writes: release }],
  };
}
