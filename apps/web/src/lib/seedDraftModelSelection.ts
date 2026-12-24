import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import {
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
} from "../providerInstances";
import { readProject } from "../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../state/environments";
import { hasExplicitComposerModelSelection } from "./chatThreadActions";

export function seedDraftModelSelection(
  draftId: DraftId,
  projectRef: ScopedProjectRef,
  carrySelection: ModelSelection | null = null,
): void {
  const store = useComposerDraftStore.getState();
  if (hasExplicitComposerModelSelection(store.getComposerDraft(draftId))) return;
  const stickySelection = store.stickyActiveProvider
    ? store.stickyModelSelectionByProvider[store.stickyActiveProvider]
    : undefined;
  const settings = readEnvironment(projectRef.environmentId)?.serverConfig?.settings;
  const providers = readEnvironmentProviders(projectRef.environmentId);
  const entries =
    providers && settings
      ? providerInstanceEntriesFor(providers, settings, projectRef.projectId)
      : undefined;
  store.applyStickyState(draftId);
  if (
    stickySelection &&
    (!entries ||
      entries.some(
        (entry) =>
          entry.instanceId === stickySelection.instanceId && entry.enabled && entry.isAvailable,
      ))
  ) {
    return;
  }

  const project = readProject(projectRef);
  const defaultSelection = settings
    ? resolveProjectSettings(settings, projectRef.projectId, project ?? undefined).settings
        .defaultModelSelection
    : (project?.defaultModelSelection ?? null);
  const resolution = resolveNewThreadModelSelection({
    defaultSelection:
      defaultSelection ??
      (!carrySelection && settings
        ? resolveProjectDefaultProviderModelSelection(
            providers ?? [],
            settings,
            projectRef.projectId,
          )
        : null),
    fallbackSelection: settings?.fallbackModelSelection ?? null,
    providers: providers ?? [],
    ...(settings ? { settings } : {}),
    projectId: projectRef.projectId,
    now: Date.now(),
  });
  const selection = resolution.fallback
    ? resolution.selection
    : (defaultSelection ?? carrySelection);
  if (selection) store.setModelSelection(draftId, selection, { replaceOptions: true });
}
