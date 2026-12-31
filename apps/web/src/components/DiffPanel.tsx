import { T, useGT, useMessages, Var, plural, part } from "gt-react";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { RegistryContext } from "@effect/atom-react";
import type { FileDiffContentsLoader, FileDiffMetadata } from "@pierre/diffs";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { ProjectId, RunId } from "@t3tools/contracts/baseSchemas";
import { CHECKPOINT_DIFF_TRUNCATED_MARKER } from "@t3tools/contracts/checkpointDiff";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ReviewBranchCommitsResult } from "@t3tools/contracts/review";
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  FlaskConicalOffIcon,
  PilcrowIcon,
} from "lucide-react";
import { type MouseEvent, useContext, useEffect, useRef, useState } from "react";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { useFileContextMenuHandler } from "../fileContextMenu";
import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { resolveDiffPathForWorkspace } from "../diffFileActions";
import { toolCallDiff } from "../lib/toolCallDiff";
import { useCheckpointDiff, useTurnItemDetail } from "~/state/queries";
import {
  branchChangesStatusRevision,
  revisionedQuery,
  workingTreeStatusRevision,
} from "@t3tools/client-runtime/state/revisionedQuery";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import {
  type DiffPanelSelection,
  resolveToolCallDiffTarget,
  selectThreadBranchBaseRef,
  selectThreadGitRepositoryPath,
  selectThreadDiffPanelSelection,
  useDiffPanelSessionStore,
  useDiffPanelStore,
} from "../diffPanelStore";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import { sanitizeNewRefName } from "@t3tools/shared/git";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import { useHideTestFiles } from "./diffs/useHideTestFiles";
import { useRenderedAppearance } from "../hooks/useTheme";
import { useStableCallback } from "../hooks/useStableCallback";
import {
  buildFileDiffEntries,
  getDiffLineStat,
  getRenderablePatch,
  getRenderablePatchSections,
  resolveFileDiffPath,
} from "../lib/diffRendering";
import { LIVE_REFRESH_MIN_INTERVAL_MS, useLiveRefresh } from "../hooks/useLiveRefresh";
import {
  useProject,
  useThreadCheckpointSummaries,
  useThreadWorkspace,
  useQuietThreadVisibleTurnItems,
  useQuietThreadProjection,
} from "../state/entities";
import { useClientSettings, updateClientSettings } from "../hooks/useSettings";
import { formatShortTimestamp } from "../timestampFormat";
import { DiffPanelLoadingState, DiffPanelShell, type DiffPanelMode } from "./DiffPanelShell";
import { useDiffWorkerPool, useDiffWorkerPoolReady } from "./DiffWorkerPoolProvider";
import { DiffStatLabel } from "./chat/DiffStatLabel";
import { DiffFilePopup } from "./diffs/DiffFilePopup";
import { DiffFileTree, type DiffFileTreeHandle } from "./diffs/DiffFileTree";
import { diffFileTreeEntries } from "./diffs/diffFileTree.logic";
import { Button, InlineButton } from "./ui/button";
import { Toggle } from "./ui/toggle-group";
import { Switch } from "./ui/switch";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxSearchInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxStatus,
  ComboboxTrigger,
} from "./ui/combobox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { useEnvironmentQuery, useEnvironmentQueryRefresh } from "../state/query";
import { useAtomCommand } from "../state/use-atom-command";
import { reviewEnvironment } from "../state/review";
import { filesystemEnvironment } from "../state/filesystem";
import { vcsEnvironment } from "../state/vcs";
import { buildBaseRefChoices, filterBaseRefChoices } from "../lib/baseRefChoices";
import { createGitDiffFileContentsLoader } from "../lib/diffFileContents";

import { useReviewFilePatches } from "./diffs/useReviewFilePatches";
import { useThreadRouteRef } from "../hooks/useThreadRouteTarget";
import { RelativeTime } from "./RelativeTime";
import { projectCommitUrl } from "@t3tools/client-runtime/change-request-links";
import {
  isRelativePathInsideFolder,
  repositorySectionForPath,
  resolveThreadGitCheckout,
  reviewSectionForRepository,
  turnDiffSections,
  type TurnDiffSection,
} from "@t3tools/client-runtime/state/thread-repositories";
import { useOpenLink } from "../browser/useOpenLink";

const UPSTREAM_BASE_REF = "@{upstream}";
const ALL_REPOSITORIES = "__all_repositories__";
const THREAD_FOLDER = "__thread_folder__";
const NO_TURN_DIFF_SECTIONS: ReadonlyArray<TurnDiffSection> = [];

function useRetainedScopedValue<T>(
  scopeKey: string | null,
  value: T | null,
  retain: boolean,
): T | null {
  const [retained, setRetained] = useState<{ readonly scopeKey: string; readonly value: T } | null>(
    null,
  );
  if (
    scopeKey !== null &&
    value !== null &&
    (retained?.scopeKey !== scopeKey || retained.value !== value)
  ) {
    setRetained({ scopeKey, value });
  } else if (
    retained !== null &&
    (scopeKey === null || (value === null && retained.scopeKey !== scopeKey))
  ) {
    setRetained(null);
  }
  if (value !== null) return value;
  return retain && scopeKey !== null && retained?.scopeKey === scopeKey ? retained.value : null;
}

interface DiffPanelProps {
  mode?: DiffPanelMode;
  /**
   * The thread whose checkout is diffed; null for a new thread, whose draft names it. The chat
   * passes its own thread: the route names the main window's, and a thread pop-out is off it.
   */
  threadRef?: ScopedThreadRef | null;
  projectId?: ProjectId | null;
  worktreePath?: string | null;
  composerDraftTarget: ScopedThreadRef | DraftId;
  workspaceMutationId: string | null;
  visible: boolean;
}

export default function DiffPanel({
  mode = "inline",
  threadRef: threadRefProp = null,
  projectId: projectIdProp = null,
  worktreePath: worktreePathProp = null,
  composerDraftTarget,
  workspaceMutationId,
  visible,
}: DiffPanelProps) {
  const gt = useGT();
  const messages = useMessages();
  const resolvedTheme = useRenderedAppearance();
  const settings = useClientSettings((settings) => ({
    diffIgnoreWhitespace: settings.diffIgnoreWhitespace,
    diffLayout: settings.diffLayout,
    timestampFormat: settings.timestampFormat,
    wordWrap: settings.wordWrap,
  }));
  const diffLayout = settings.diffLayout;
  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const wordWrap = wordWrapOverride ?? settings.wordWrap;
  const diffIgnoreWhitespace =
    useDiffPanelSessionStore((state) => state.ignoreWhitespace) ?? settings.diffIgnoreWhitespace;
  const [hideTestFiles, setHideTestFiles] = useHideTestFiles();
  const [baseRefQuery, setBaseRefQuery] = useState("");
  const [baseRefPickerOpen, setBaseRefPickerOpen] = useState(false);
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  // The open commit menu keeps the list it opened with, so rows do not move under the pointer.
  const [openCommitMenu, setOpenCommitMenu] = useState<ReviewBranchCommitsResult | null>(null);
  const [popupState, setPopupState] = useState<{
    scopeKey: string | null;
    filePath: string | null;
  }>({ scopeKey: null, filePath: null });
  const diffFileTreeRef = useRef<DiffFileTreeHandle>(null);
  const [allFoldersExpanded, setAllFoldersExpanded] = useState(true);

  const fallbackRouteThreadRef = useThreadRouteRef();
  const routeThreadRef = threadRefProp ?? fallbackRouteThreadRef;
  const threadRef = routeThreadRef;
  const activeThreadId = threadRef?.threadId ?? null;
  const serverThreadWorkspace = useThreadWorkspace(threadRef);
  // A new thread has no server thread yet; its draft names the checkout to diff.
  const draftThread = useComposerDraftStore((store) =>
    threadRef === null && typeof composerDraftTarget === "string"
      ? store.getDraftSession(composerDraftTarget)
      : null,
  );
  const activeThread =
    threadRef !== null && serverThreadWorkspace !== null
      ? {
          environmentId: threadRef.environmentId,
          projectId: serverThreadWorkspace.projectId,
          worktreePath: serverThreadWorkspace.worktreePath,
        }
      : draftThread;
  const panelThreadRef =
    threadRef ??
    (draftThread ? scopeThreadRef(draftThread.environmentId, draftThread.threadId) : null);
  const activeEnvironmentId = activeThread?.environmentId ?? routeThreadRef?.environmentId ?? null;
  const fileAccess = useFilesystemReadAccess(activeEnvironmentId, messages);
  const { canReadFiles } = fileAccess;
  const activeProjectId = activeThread?.projectId ?? projectIdProp;
  const activeProject = useProject(
    activeEnvironmentId !== null && activeProjectId !== null
      ? {
          environmentId: activeEnvironmentId,
          projectId: activeProjectId,
        }
      : null,
  );
  const isScratchProject = activeProject?.isScratch === true;
  const threadWorktreePath = activeThread?.worktreePath ?? worktreePathProp;
  const hasActiveContext = activeEnvironmentId !== null && activeProjectId !== null;
  const activeCwd = threadWorktreePath ?? activeProject?.workspaceRoot;
  const onFileContextMenu = useFileContextMenuHandler(activeEnvironmentId);
  const getDiffFileContents = useAtomCommand(reviewEnvironment.diffFileContents);
  const atomRegistry = useContext(RegistryContext);
  const gitStatusScopeKey =
    !isScratchProject && activeEnvironmentId !== null && activeCwd != null
      ? JSON.stringify([activeEnvironmentId, activeCwd])
      : null;
  const gitStatusQuery = useEnvironmentQuery(
    visible && !isScratchProject && activeEnvironmentId !== null && activeCwd != null
      ? vcsEnvironment.status({
          environmentId: activeEnvironmentId,
          input: { cwd: activeCwd, includeRemote: false },
        })
      : null,
  );
  const gitStatusData = useRetainedScopedValue(gitStatusScopeKey, gitStatusQuery.data, !visible);
  const activeRepositoryRoot =
    gitStatusData?.workingTree.rootPath ??
    (threadWorktreePath ? undefined : activeProject?.repositoryIdentity?.rootPath);
  const storedDiffSelection = useDiffPanelStore((state) =>
    selectThreadDiffPanelSelection(state, panelThreadRef),
  );
  // The checkout the Git scopes read: the thread's folder, or a repository the thread changed.
  // A plain folder has no history of its own, so it starts on the latest one changed.
  const repositoryStructure = useQuietThreadProjection(
    visible || storedDiffSelection.kind === "tool-call" ? threadRef : null,
  );
  const tracksFolders = !isScratchProject && (activeProject?.trackedFolders?.length ?? 0) > 0;
  // Unchanged repositories are listed too: work done outside a turn only shows in these scopes.
  const taskFolderScopeKey =
    activeThread != null && threadWorktreePath !== null
      ? JSON.stringify([activeThread.environmentId, threadWorktreePath])
      : null;
  const taskFolderQuery = useEnvironmentQuery(
    visible && !isScratchProject && activeEnvironmentId !== null && threadWorktreePath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId: activeEnvironmentId,
          input: { worktreePath: threadWorktreePath },
        })
      : null,
  );
  const taskFolderData = useRetainedScopedValue(taskFolderScopeKey, taskFolderQuery.data, !visible);
  const projectFoldersScopeKey =
    tracksFolders && activeThread != null && threadWorktreePath === null
      ? JSON.stringify([activeThread.environmentId, activeThread.projectId])
      : null;
  const projectFoldersQuery = useEnvironmentQuery(
    visible &&
      tracksFolders &&
      activeEnvironmentId !== null &&
      activeProjectId !== null &&
      threadWorktreePath === null
      ? filesystemEnvironment.listFolders({
          environmentId: activeEnvironmentId,
          input: { projectId: activeProjectId },
        })
      : null,
  );
  const projectFoldersData = useRetainedScopedValue(
    projectFoldersScopeKey,
    projectFoldersQuery.data,
    !visible,
  );
  const retainedRepositoryStructure = useRetainedScopedValue(
    threadRef ? JSON.stringify([threadRef.environmentId, threadRef.threadId]) : null,
    repositoryStructure,
    !visible,
  );
  const gitRepositoryPath = useDiffPanelStore((state) =>
    selectThreadGitRepositoryPath(state, panelThreadRef),
  );
  const {
    gitRepositories,
    threadFolderIsRepo,
    gitRepository,
    gitCwd,
    gitRepositoryResolving,
    gitRepositoryError,
  } = resolveThreadGitCheckout({
    projection: retainedRepositoryStructure?.projection ?? null,
    taskFolder: taskFolderData?.taskFolder ?? null,
    folders: projectFoldersData?.folders ?? null,
    threadCwd: activeCwd ?? null,
    threadFolderIsRepo: !isScratchProject && (gitStatusData?.isRepo ?? true),
    repositoryPath: gitRepositoryPath,
    discoveryError: taskFolderQuery.error ?? projectFoldersQuery.error,
    isPending:
      (taskFolderQuery.isPending && taskFolderData === null) ||
      (projectFoldersQuery.isPending && projectFoldersData === null),
  });
  const repositoryKey =
    activeEnvironmentId !== null && activeProject && gitCwd
      ? JSON.stringify([
          activeEnvironmentId,
          activeProject.repositoryIdentity?.rootPath ?? activeProject.workspaceRoot,
          gitRepository?.repositoryPath ?? null,
        ])
      : undefined;
  const isGitRepo = threadFolderIsRepo || gitRepository !== null;
  const turnDiffSummaries = useThreadCheckpointSummaries(threadRef);
  const orderedTurnDiffSummaries = turnDiffSummaries.toSorted((left, right) => {
    if (left.checkpointTurnCount !== right.checkpointTurnCount) {
      return right.checkpointTurnCount - left.checkpointTurnCount;
    }
    return right.completedAt.localeCompare(left.completedAt);
  });
  const latestTurn = orderedTurnDiffSummaries[0];
  const hasRepositoryChanges = turnDiffSummaries.some(
    (summary) => summary.repositories !== undefined,
  );
  // Only fall back to turn diffs once a successful listing rules out a Git checkout.
  const turnDiffsOnly =
    !isGitRepo && hasRepositoryChanges && !gitRepositoryError && !gitRepositoryResolving;
  const rememberedBaseRef = useDiffPanelStore(
    (state) =>
      (repositoryKey === undefined ? undefined : state.branchBaseRefByRepository[repositoryKey]) ??
      selectThreadBranchBaseRef(state, panelThreadRef),
  );
  const diffSelection: DiffPanelSelection =
    latestTurn !== undefined &&
    (storedDiffSelection.kind === "latest-turn" ||
      (turnDiffsOnly &&
        storedDiffSelection.kind !== "turn" &&
        storedDiffSelection.kind !== "tool-call"))
      ? { kind: "turn", turnId: latestTurn.runId, filePath: null, revealRequestId: 0 }
      : storedDiffSelection.kind === "latest-turn"
        ? { kind: "branch", baseRef: rememberedBaseRef ?? UPSTREAM_BASE_REF }
        : storedDiffSelection.kind === "branch"
          ? {
              kind: "branch",
              baseRef: storedDiffSelection.baseRef ?? rememberedBaseRef ?? UPSTREAM_BASE_REF,
            }
          : storedDiffSelection;
  const toolCallSelection = diffSelection.kind === "tool-call" ? diffSelection : null;
  // Turn and git diffs name files from the repository root; a tool call's diff names them as
  // its provider recorded them, absolute or relative to the workspace.
  const diffPathRepositoryRoot = toolCallSelection ? undefined : activeRepositoryRoot;
  const isGitSelection =
    diffSelection.kind === "branch" ||
    diffSelection.kind === "unstaged" ||
    diffSelection.kind === "commit";
  const toolCallItems = useQuietThreadVisibleTurnItems(toolCallSelection ? threadRef : null);
  const toolCallTarget =
    toolCallSelection && threadRef
      ? {
          ...resolveToolCallDiffTarget(toolCallSelection, toolCallItems),
          environmentId: threadRef.environmentId,
        }
      : null;
  const toolCallScopeKey = toolCallTarget
    ? JSON.stringify([
        toolCallTarget.environmentId,
        toolCallTarget.threadId,
        toolCallTarget.itemId,
        toolCallTarget.revision,
      ])
    : null;
  const toolCallDetail = useTurnItemDetail(visible ? toolCallTarget : null);
  const toolCallItem = useRetainedScopedValue(
    toolCallScopeKey,
    toolCallDetail.data?.item ?? null,
    toolCallDetail.error === null,
  );

  const threadLoaded = repositoryStructure !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rewrites the persisted diff store selection when the selected turn disappears
  useEffect(() => {
    if (!threadRef || !threadLoaded || storedDiffSelection.kind !== "turn") return;
    useDiffPanelStore.getState().reconcileTurnSelection(
      threadRef,
      orderedTurnDiffSummaries.map((summary) => summary.runId),
    );
  }, [storedDiffSelection, orderedTurnDiffSummaries, threadRef, threadLoaded]);

  // A side chat's or subagent's tool call lives on its own thread, whose runs the parent lacks.
  const toolCallThread = useQuietThreadProjection(
    toolCallSelection && threadRef && toolCallSelection.threadId !== threadRef.threadId
      ? scopeThreadRef(threadRef.environmentId, toolCallSelection.threadId)
      : null,
  );
  const runRolledBack = (
    thread: EnvironmentThreadStructure | null,
    runId: RunId | null | undefined,
  ) =>
    thread?.projection.runs.some((run) => run.id === runId && run.status === "rolled_back") ??
    false;
  const toolCallRolledBack =
    toolCallSelection !== null &&
    (runRolledBack(toolCallThread ?? repositoryStructure, toolCallItem?.runId) ||
      (repositoryStructure?.projection.subagents.some(
        (subagent) =>
          subagent.childThreadId === toolCallSelection.threadId &&
          runRolledBack(repositoryStructure, subagent.runId),
      ) ??
        false));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rewrites the persisted diff store selection when a rewind discards the selected tool call
  useEffect(() => {
    if (!threadRef || !toolCallRolledBack) return;
    useDiffPanelStore.getState().selectGitScope(threadRef, "branch");
  }, [toolCallRolledBack, threadRef]);

  const selectedRunId = diffSelection?.kind === "turn" ? diffSelection.turnId : null;
  const selectedGitScope =
    diffSelection?.kind === "unstaged" || diffSelection?.kind === "commit"
      ? diffSelection.kind
      : "branch";
  const selectedCommitSha = diffSelection?.kind === "commit" ? diffSelection.sha : null;
  const selectedBaseRef =
    diffSelection?.kind === "branch" || diffSelection?.kind === "commit"
      ? diffSelection.baseRef
      : null;
  const selectedFilePath = diffSelection?.kind === "turn" ? (diffSelection.filePath ?? null) : null;
  const selectedFileRevealRequestId =
    diffSelection?.kind === "turn" ? diffSelection.revealRequestId : 0;
  const selectedTurn =
    selectedRunId === null
      ? undefined
      : (orderedTurnDiffSummaries.find((summary) => summary.runId === selectedRunId) ??
        orderedTurnDiffSummaries[0]);
  const selectedCheckpointTurnCount = selectedTurn?.checkpointTurnCount;
  const sectionId = toolCallSelection
    ? `tool-call:${toolCallSelection.threadId}:${toolCallSelection.itemId}`
    : selectedTurn
      ? `turn:${selectedTurn.runId}`
      : selectedCommitSha !== null
        ? `commit:${selectedCommitSha}`
        : selectedGitScope;
  const selectedCheckpointRange =
    typeof selectedCheckpointTurnCount === "number"
      ? {
          fromTurnCount: Math.max(0, selectedCheckpointTurnCount - 1),
          toTurnCount: selectedCheckpointTurnCount,
        }
      : null;
  const checkpointDiffScopeKey =
    (isGitRepo || hasRepositoryChanges) &&
    selectedTurn !== undefined &&
    activeThread &&
    selectedCheckpointRange
      ? JSON.stringify([
          activeThread.environmentId,
          activeThreadId,
          selectedTurn.runId,
          selectedCheckpointRange.fromTurnCount,
          selectedCheckpointRange.toTurnCount,
          diffIgnoreWhitespace,
        ])
      : null;
  const activeCheckpointDiff = useCheckpointDiff(
    {
      environmentId: activeThread?.environmentId ?? null,
      threadId: activeThreadId,
      fromTurnCount: selectedCheckpointRange?.fromTurnCount ?? null,
      toTurnCount: selectedCheckpointRange?.toTurnCount ?? null,
      ignoreWhitespace: diffIgnoreWhitespace,
      cacheScope: selectedTurn ? `turn:${selectedTurn.runId}` : null,
    },
    { enabled: visible && (isGitRepo || hasRepositoryChanges) && selectedTurn !== undefined },
  );
  const checkpointDiffData = useRetainedScopedValue(
    checkpointDiffScopeKey,
    activeCheckpointDiff.data,
    activeCheckpointDiff.error === null,
  );
  const branchDiffPreviewScopeKey =
    canReadFiles && isGitSelection && activeEnvironmentId !== null && gitCwd
      ? JSON.stringify([
          activeEnvironmentId,
          panelThreadRef?.threadId ?? null,
          gitCwd,
          selectedBaseRef,
          selectedCommitSha,
          selectedGitScope,
          diffIgnoreWhitespace,
        ])
      : null;
  const branchDiffPreviewInput =
    visible && canReadFiles && isGitSelection && activeEnvironmentId !== null && gitCwd
      ? {
          cwd: gitCwd,
          ...(selectedBaseRef ? { baseRef: selectedBaseRef } : {}),
          ...(selectedCommitSha !== null ? { commitSha: selectedCommitSha } : {}),
          ignoreWhitespace: diffIgnoreWhitespace,
          metadataOnly: true,
          ...(selectedCommitSha === null
            ? {
                sourceKind:
                  selectedGitScope === "unstaged"
                    ? ("working-tree" as const)
                    : ("branch-range" as const),
              }
            : {}),
        }
      : undefined;
  const canRefreshGitDiff =
    isGitRepo && isGitSelection && activeEnvironmentId !== null && gitCwd != null;
  // The repository the preview reads; the same query as the thread folder's when they match.
  const gitCwdStatusQuery = useEnvironmentQuery(
    branchDiffPreviewInput && selectedCommitSha === null && activeEnvironmentId !== null && gitCwd
      ? vcsEnvironment.status({
          environmentId: activeEnvironmentId,
          input: { cwd: gitCwd, includeRemote: false },
        })
      : null,
  );
  const statusRevision =
    selectedGitScope === "unstaged"
      ? workingTreeStatusRevision(gitCwdStatusQuery.data)
      : branchChangesStatusRevision(gitCwdStatusQuery.data);
  // Read under the workspace mutation id so mutations made while hidden still refetch on show.
  const branchDiffPreviewAtom =
    branchDiffPreviewInput && activeEnvironmentId !== null
      ? revisionedQuery(
          reviewEnvironment.diffPreview({
            environmentId: activeEnvironmentId,
            input: branchDiffPreviewInput,
          }),
          canRefreshGitDiff ? workspaceMutationId : undefined,
          statusRevision === undefined ? {} : { detail: statusRevision },
        )
      : null;
  const branchDiffPreview = useEnvironmentQuery(branchDiffPreviewAtom, messages);
  // Keep the last loaded preview for this scope while hidden so AnnotatableCodeView stays mounted.
  const preview = useRetainedScopedValue(
    branchDiffPreviewScopeKey,
    branchDiffPreview.data,
    branchDiffPreview.error === null,
  );
  const workerPoolReady = useDiffWorkerPoolReady(useDiffWorkerPool());
  const branchDiffPreviewIsPending = useEnvironmentQueryRefresh(branchDiffPreviewAtom).isPending;
  const commitListBaseRef = selectedBaseRef ?? rememberedBaseRef;
  const branchCommitsQuery = useEnvironmentQuery(
    visible && scopeMenuOpen && isGitRepo && canReadFiles && activeEnvironmentId !== null && gitCwd
      ? reviewEnvironment.branchCommits({
          environmentId: activeEnvironmentId,
          input: {
            cwd: gitCwd,
            ...(commitListBaseRef ? { baseRef: commitListBaseRef } : {}),
          },
        })
      : null,
    messages,
  );
  const branchCommits = openCommitMenu ?? branchCommitsQuery.data;
  const activeThreadRefreshKey = panelThreadRef
    ? `${panelThreadRef.environmentId}:${panelThreadRef.threadId}`
    : null;

  const selectedGitSource = preview?.sources.find(
    (source) =>
      source.kind ===
      (selectedGitScope === "unstaged"
        ? "working-tree"
        : selectedGitScope === "commit"
          ? "commit"
          : "branch-range"),
  );
  const comparisonHeadRef =
    selectedGitSource?.headRef ??
    (gitRepository === null ? gitStatusData?.refName : null) ??
    "HEAD";
  const comparisonBaseRef = selectedGitSource?.baseRef ?? selectedBaseRef ?? UPSTREAM_BASE_REF;
  const upstreamLabel = gt({
    context: "the Git branch that the current branch tracks",
  })`Upstream`;
  const comparisonBaseLabel =
    comparisonBaseRef === UPSTREAM_BASE_REF ? upstreamLabel : comparisonBaseRef;
  const selectedCommitSubject =
    selectedCommitSha !== null && selectedGitSource?.headRef === selectedCommitSha
      ? selectedGitSource.commitSubject
      : undefined;
  const selectedGitScopeLabel =
    selectedCommitSha !== null
      ? (selectedCommitSubject ?? gt`Commit ${{ sha: selectedCommitSha.slice(0, 7) }}`)
      : selectedGitScope === "unstaged"
        ? gt`Uncommitted`
        : gt`Changes`;
  const selectedTurnLabel = gt`Turn ${{ count: selectedCheckpointTurnCount ?? "?" }}`;
  const selectedScopeLabel = toolCallSelection
    ? gt`Tool call`
    : isGitSelection
      ? selectedCommitSha !== null
        ? (selectedCommitSubject ?? gt({ context: "a git commit" })`Commit`)
        : selectedGitScopeLabel
      : selectedTurn === undefined || selectedTurn.runId === latestTurn?.runId
        ? gt`Latest turn`
        : selectedTurnLabel;
  const reviewSectionTitle = toolCallSelection
    ? gt`Tool call`
    : selectedTurn
      ? selectedTurnLabel
      : selectedGitScopeLabel;
  const reviewSection = reviewSectionForRepository(
    { id: sectionId, title: reviewSectionTitle, kind: diffSelection.kind },
    isGitSelection ? gitRepository : null,
  );
  const collapseScopeKey = panelThreadRef
    ? `${panelThreadRef.environmentId}:${panelThreadRef.threadId}:${reviewSection.id}`
    : null;
  const headerCommitSha = selectedRunId === null ? selectedCommitSha : null;
  // The project's remote is the thread folder's; another repository's commits are not on it.
  const commitLinkIdentity =
    gitRepository === null && !gitRepositoryResolving ? activeProject?.repositoryIdentity : null;
  const selectedCommitUrl =
    headerCommitSha !== null ? projectCommitUrl(commitLinkIdentity, headerCommitSha) : null;
  const openLink = useOpenLink(threadRef);
  // A SHA link goes to the code host; it must not route back into this pane's commit selection.
  const openCommitUrl = (event: MouseEvent<HTMLElement>, url: string) => {
    event.stopPropagation();
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button === 1)
      return;
    event.preventDefault();
    void openLink(url, { event });
  };
  const refreshPreviewQuery = branchDiffPreview.refresh;
  const refreshDiffFromUserAction = () => {
    if (gitRepositoryError) {
      if (threadWorktreePath !== null) taskFolderQuery.refresh();
      else projectFoldersQuery.refresh();
      return;
    }
    if (activeThread && branchDiffPreviewInput) {
      reviewEnvironment.markDiffPreviewUserRefresh(atomRegistry, {
        environmentId: activeThread.environmentId,
        input: branchDiffPreviewInput,
      });
    }
    refreshPreviewQuery();
  };

  const threadFolderName = activeProject?.title ?? gt`Project folder`;
  const gitDiff = selectedGitSource?.diff;

  const toolCallPreview =
    toolCallSelection && toolCallItem?.type === "file_change"
      ? toolCallDiff(toolCallItem, activeCwd, messages)
      : null;
  const turnSections =
    selectedTurn && checkpointDiffData
      ? turnDiffSections(checkpointDiffData, threadFolderName)
      : NO_TURN_DIFF_SECTIONS;
  // Sections only matter when a repository changed; otherwise the turn has its one patch.
  const repositorySections = turnSections.some((section) => section.repositoryPath !== null)
    ? turnSections
    : NO_TURN_DIFF_SECTIONS;
  const repositoryFilter =
    diffSelection?.kind === "turn" ? (diffSelection.repository ?? null) : null;
  const selectedSection =
    repositorySections.find((section) => section.key === repositoryFilter) ?? null;
  const shownSections = selectedSection ? [selectedSection] : repositorySections;
  const selectedPatch = toolCallSelection
    ? toolCallPreview?.patch
    : selectedTurn
      ? shownSections.length > 0
        ? shownSections.map((section) => section.diff).join("\n")
        : checkpointDiffData?.diff
      : gitDiff;
  const isSelectedPatchTruncated =
    toolCallPreview?.truncated === true ||
    (isGitSelection && selectedGitSource?.truncated === true) ||
    (!toolCallSelection &&
      selectedTurn !== undefined &&
      selectedPatch?.endsWith(CHECKPOINT_DIFF_TRUNCATED_MARKER) === true);
  const selectedPatchQuery = toolCallSelection
    ? toolCallDetail
    : selectedTurn
      ? activeCheckpointDiff
      : branchDiffPreview;
  const selectedPatchData = toolCallSelection
    ? toolCallItem
    : selectedTurn
      ? checkpointDiffData
      : preview;
  const isLoadingSelectedPatch =
    selectedPatchQuery.isPending &&
    (selectedPatchData === null ||
      (isGitSelection && preview?.incomplete === true && selectedGitSource?.files?.length === 0));
  const selectedPatchError = toolCallSelection
    ? toolCallDetail.error
    : selectedTurn
      ? activeCheckpointDiff.error
      : branchDiffPreview.error;
  const selectedPatchLoadingLabel = toolCallSelection
    ? gt`Loading tool call diff...`
    : selectedTurn
      ? gt`Loading checkpoint diff...`
      : selectedGitScope === "unstaged"
        ? gt`Loading uncommitted changes...`
        : selectedGitScope === "commit"
          ? gt`Loading commit...`
          : gt`Loading changes...`;
  const hasResolvedPatch = typeof selectedPatch === "string";
  const hasNoNetChanges =
    hasResolvedPatch &&
    selectedPatch.trim().length === 0 &&
    !preview?.incomplete &&
    (!selectedGitSource?.patchesDeferred || selectedGitSource.files?.length === 0);
  const lazySource =
    isGitSelection &&
    (selectedGitSource?.truncated || selectedGitSource?.patchesDeferred) &&
    selectedGitSource.files?.length
      ? selectedGitSource
      : null;
  const renderablePatch =
    shownSections.length > 0
      ? getRenderablePatchSections(
          shownSections,
          `diff-panel:${resolvedTheme}`,
          { source: checkpointDiffData },
          messages,
        )
      : getRenderablePatch(
          lazySource ? undefined : selectedPatch,
          `diff-panel:${resolvedTheme}`,
          {
            compactPartialHunkOffsets: isGitSelection,
            source: selectedPatchData,
            ...(toolCallSelection ? { ignoreWhitespace: diffIgnoreWhitespace } : {}),
          },
          messages,
        );
  const recordedToolCallFileCount =
    toolCallSelection && toolCallItem?.type === "file_change"
      ? (toolCallItem.changes?.length ?? 0)
      : 0;
  const omittedToolCallFiles =
    renderablePatch?.kind === "files"
      ? Math.max(0, recordedToolCallFileCount - renderablePatch.files.length)
      : 0;
  const fileStats = new Map(lazySource?.files?.map((file) => [file.path, file]));
  const sourceLineStat =
    isGitSelection && selectedGitSource?.files
      ? selectedGitSource.files.reduce(
          (total, file) => ({
            additions: total.additions + file.additions,
            deletions: total.deletions + file.deletions,
          }),
          { additions: 0, deletions: 0 },
        )
      : null;
  const currentLoadDiffFiles =
    isGitSelection && activeEnvironmentId !== null && preview && selectedGitSource && canReadFiles
      ? createGitDiffFileContentsLoader(getDiffFileContents, {
          environmentId: activeEnvironmentId,
          cwd: preview.cwd,
          sourceKind: selectedGitSource.kind,
          baseRef:
            selectedBaseRef === UPSTREAM_BASE_REF ? selectedBaseRef : selectedGitSource.baseRef,
          headRef: selectedGitSource.headRef,
          cacheKey: selectedGitSource.diffHash,
        })
      : undefined;
  const loadDiffFiles: FileDiffContentsLoader = useStableCallback(async (fileDiff) => {
    if (!currentLoadDiffFiles) {
      throw new Error(gt`Diff file contents are unavailable for this selection.`);
    }
    return currentLoadDiffFiles(fileDiff);
  });
  const canSelectBranchBase = canReadFiles && canRefreshGitDiff && selectedGitScope === "branch";
  const branchRefsCwd = preview?.cwd ?? gitCwd;
  const branchRefsTarget =
    visible && baseRefPickerOpen && canSelectBranchBase && activeThread && branchRefsCwd
      ? { environmentId: activeThread.environmentId, cwd: branchRefsCwd }
      : null;
  const baseRefSearch = sanitizeNewRefName(baseRefQuery);
  const localBranchRefs = useEnvironmentQuery(
    branchRefsTarget
      ? vcsEnvironment.listRefs({
          environmentId: branchRefsTarget.environmentId,
          input: {
            cwd: branchRefsTarget.cwd,
            includeMatchingRemoteRefs: true,
            refKind: "local",
            ...(baseRefSearch.length > 0 ? { query: baseRefSearch } : {}),
            limit: 100,
          },
        })
      : null,
  );
  const remoteBranchRefs = useEnvironmentQuery(
    branchRefsTarget
      ? vcsEnvironment.listRefs({
          environmentId: branchRefsTarget.environmentId,
          input: {
            cwd: branchRefsTarget.cwd,
            includeMatchingRemoteRefs: true,
            refKind: "remote",
            ...(baseRefSearch.length > 0 ? { query: baseRefSearch } : {}),
            limit: 100,
          },
        })
      : null,
  );
  const isLoadingBaseRefs = [localBranchRefs, remoteBranchRefs].some(
    (refs) => refs.isPending && refs.data === null,
  );
  const baseRefsError = localBranchRefs.error ?? remoteBranchRefs.error;
  const baseRefChoices = buildBaseRefChoices(
    localBranchRefs.data?.refs.filter((ref) => ref.name !== comparisonHeadRef) ?? [],
    remoteBranchRefs.data?.refs ?? [],
  );
  const matchingBaseRefChoices = filterBaseRefChoices(baseRefChoices, baseRefQuery);
  const valueForBaseRefChoice = (choice: (typeof baseRefChoices)[number]) =>
    selectedBaseRef && selectedBaseRef === choice.remote?.name
      ? selectedBaseRef
      : (choice.local?.name ?? choice.remote?.name ?? choice.id);
  const baseRefChoiceByItem = new Map(
    baseRefChoices.map((choice) => [valueForBaseRefChoice(choice), choice]),
  );
  const baseRefItems = [UPSTREAM_BASE_REF, ...baseRefChoiceByItem.keys()];
  const filteredBaseRefItems = [
    ...(baseRefSearch.length === 0 ||
    upstreamLabel.toLocaleLowerCase().includes(baseRefQuery.trim().toLocaleLowerCase()) ||
    upstreamLabel.toLocaleLowerCase().includes(baseRefSearch.toLocaleLowerCase())
      ? [UPSTREAM_BASE_REF]
      : []),
    ...matchingBaseRefChoices.map(valueForBaseRefChoice),
  ];
  const openPopupFilePath = popupState.scopeKey === collapseScopeKey ? popupState.filePath : null;
  const {
    isPending: areFilePatchesPending,
    fileStates,
    retry,
    requestFile,
    renderableFiles,
  } = useReviewFilePatches({
    enabled: visible,
    environmentId: activeEnvironmentId ?? undefined,
    cwd: preview?.cwd,
    source: lazySource,
    baseRef:
      selectedCommitSha !== null ? selectedBaseRef : (lazySource?.baseRef ?? selectedBaseRef),
    ignoreWhitespace: diffIgnoreWhitespace,
    theme: resolvedTheme,
    previewInput: branchDiffPreviewInput,
    preview: renderablePatch,
    activePath: openPopupFilePath,
    startsFolded: false,
  });
  const refreshBranchDiffPreview = refreshPreviewQuery;
  const diffRefreshKey = `diff:${activeThreadRefreshKey ?? ""}`;

  // The panel stays mounted while hidden, and edits made outside T3 Code bump no mutation id, so
  // showing it revalidates the diff; that also stands in for focus events missed while hidden.
  // A git diff is too costly to repeat on a timer nobody asked for. A diff read within the floor,
  // such as a mutation's refetch while hidden, already counts as that revalidation.
  useLiveRefresh(
    branchDiffPreview.data !== null && !branchDiffPreview.isPending
      ? () => {
          // A read that began after this render, as a thread switch's, is that revalidation.
          if (branchDiffPreviewIsPending()) return false;
          if (Date.now() - branchDiffPreview.dataUpdatedAt < LIVE_REFRESH_MIN_INTERVAL_MS) {
            return false;
          }
          refreshBranchDiffPreview();
          return true;
        }
      : null,
    {
      enabled: visible && canReadFiles && canRefreshGitDiff,
      key: diffRefreshKey,
      intervalMs: null,
      refreshOnShow: true,
    },
  );

  const isRefreshingDiff = branchDiffPreview.isPending || areFilePatchesPending;
  const repeatedStatPaths = new Set<string>();
  if (lazySource) {
    const seenPaths = new Set<string>();
    for (const file of renderableFiles) {
      const path = resolveFileDiffPath(file);
      if (seenPaths.has(path)) repeatedStatPaths.add(path);
      seenPaths.add(path);
    }
  }
  const pathOccurrences = new Map<string, number>();
  const renderableFileEntries = buildFileDiffEntries(renderableFiles).map((entry) => {
    if (!isGitSelection) return entry;
    const { fileDiff } = entry;
    // Metadata's change type can be missing or differ from the patch's; key each path's identity by path.
    const pathKey = JSON.stringify([fileDiff.prevName ?? fileDiff.name, fileDiff.name]);
    const occurrence = pathOccurrences.get(pathKey) ?? 0;
    pathOccurrences.set(pathKey, occurrence + 1);
    return { ...entry, fileKey: `${pathKey}:${occurrence}` };
  });
  const testFileCount = renderableFiles.filter((file) =>
    isTestChangedFile(resolveFileDiffPath(file)),
  ).length;
  const isFileShown = (file: FileDiffMetadata) => {
    const path = resolveFileDiffPath(file);
    return (
      !hideTestFiles ||
      path === selectedFilePath ||
      path === openPopupFilePath ||
      !isTestChangedFile(path)
    );
  };
  const shownFileEntries = renderableFileEntries.filter(({ fileDiff }) => isFileShown(fileDiff));
  const diffLineStat = sourceLineStat ?? getDiffLineStat(renderableFiles);
  const fileTreeEntries = diffFileTreeEntries(shownFileEntries.map((entry) => entry.fileDiff));
  const hasTreeDirectories = fileTreeEntries.some((entry) => entry.path.includes("/"));
  const openPopupFile = useStableCallback((filePath: string) => {
    const exists = renderableFileEntries.some(
      (candidate) => resolveFileDiffPath(candidate.fileDiff) === filePath,
    );
    if (!exists) return false;
    setPopupState({ scopeKey: collapseScopeKey, filePath });
    if (lazySource) requestFile(filePath);
    return true;
  });
  const closePopup = () => {
    setPopupState({ scopeKey: collapseScopeKey, filePath: null });
  };
  const activePopupEntry =
    openPopupFilePath === null
      ? null
      : (renderableFileEntries.find(
          (entry) => resolveFileDiffPath(entry.fileDiff) === openPopupFilePath,
        ) ?? null);
  const activePopupFileState =
    openPopupFilePath === null ? undefined : fileStates.get(openPopupFilePath);
  const activePopupFileIsPending =
    activePopupEntry !== null &&
    activePopupEntry.fileDiff.cacheKey?.endsWith(":pending") === true &&
    !activePopupFileState?.error &&
    !activePopupFileState?.empty;
  const activePopupFileStat =
    openPopupFilePath === null
      ? undefined
      : (fileStats.get(openPopupFilePath) ??
        (activePopupEntry !== null && !activePopupFileIsPending
          ? getDiffLineStat([activePopupEntry.fileDiff])
          : undefined));

  // A file another view asked to reveal (a chat diff link): retried as the diff loads until it
  // holds the file, then not again until a new request, so it does not undo what the user did since.
  const externalRevealKey =
    collapseScopeKey === null || !selectedFilePath
      ? null
      : JSON.stringify([selectedFilePath, selectedFileRevealRequestId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens an externally requested file in the diff popup once the diff loads
  useEffect(() => {
    if (
      !selectedFilePath ||
      collapseScopeKey === null ||
      externalRevealKey === null ||
      useDiffPanelSessionStore.getState().revealedFileRequestByScopeKey[collapseScopeKey] ===
        externalRevealKey
    ) {
      return;
    }
    if (openPopupFile(selectedFilePath)) {
      useDiffPanelSessionStore.getState().rememberRevealedFile(collapseScopeKey, externalRevealKey);
    }
  }, [collapseScopeKey, externalRevealKey, selectedFilePath, openPopupFile]);

  // A tracked repository's file is named from the thread's folder; on disk it belongs to the
  // repository's own folder, which may sit outside the thread's.
  const repositoryFileTarget = (filePath: string) => {
    // A Git scope of a repository lists paths from that repository's folder.
    if (isGitSelection && gitRepository !== null) {
      const folder = workspaceRelativeFilePath(gitRepository.cwd, activeCwd);
      // A leading `~` reads as the home folder and a POSIX backslash as a separator.
      const readable = folder !== null && !folder.startsWith("~") && !folder.includes("\\");
      const threadPath = !readable ? null : folder === "." ? filePath : `${folder}/${filePath}`;
      return {
        path: filePath,
        // A path the file action would refuse (a POSIX path like `a:/repo`) opens in the editor.
        threadPath:
          threadPath !== null &&
          resolveDiffPathForWorkspace({
            filePath: threadPath,
            workspaceRoot: activeCwd,
            repositoryRoot: undefined,
          }) !== null
            ? threadPath
            : null,
        cwd: gitRepository.cwd,
      };
    }
    const match = repositorySectionForPath(repositorySections, filePath);
    if (match === null) return null;
    return {
      path: match.path,
      threadPath: isRelativePathInsideFolder(match.section.relativePath) ? filePath : null,
      cwd: selectedTurn?.repositories?.find(
        (repository) => repository.repositoryPath === match.section.repositoryPath,
      )?.cwd,
    };
  };
  const openDiffFileContextMenu = (filePath: string, event: MouseEvent<HTMLElement>) => {
    const repositoryFile = repositoryFileTarget(filePath);
    onFileContextMenu(
      repositoryFile?.cwd === undefined
        ? {
            environmentId: activeEnvironmentId,
            filePath,
            workspaceRoot: activeCwd,
            repositoryRoot: repositoryFile ? undefined : diffPathRepositoryRoot,
          }
        : {
            environmentId: activeEnvironmentId,
            filePath: repositoryFile.path,
            workspaceRoot: repositoryFile.cwd,
          },
      event,
    );
  };

  const selectTurn = (runId: RunId) => {
    if (!threadRef) return;
    useDiffPanelStore.getState().selectTurn(threadRef, runId);
  };
  const selectGitScope = (scope: "branch" | "unstaged") => {
    if (!panelThreadRef) return;
    useDiffPanelStore.getState().selectGitScope(panelThreadRef, scope);
  };
  const selectBranchBaseRef = (baseRef: string) => {
    if (!panelThreadRef) return;
    useDiffPanelStore
      .getState()
      .selectBranchBaseRef(
        panelThreadRef,
        baseRef,
        gitRepository?.repositoryPath ?? null,
        repositoryKey,
      );
  };
  const selectGitRepository = (value: string) => {
    if (!panelThreadRef) return;
    const nextPath = value === THREAD_FOLDER ? null : value;
    // Saved even when already shown: an unsaved default moves to the repository changed last.
    useDiffPanelStore.getState().selectGitRepository(panelThreadRef, nextPath);
    if (nextPath === (gitRepository?.repositoryPath ?? null)) return;
    // A commit or base ref of the repository being left means nothing in the next one.
    if (selectedCommitSha === null && rememberedBaseRef === null) return;
    useDiffPanelStore.getState().selectBranchBaseRef(panelThreadRef, null);
    if (selectedGitScope === "unstaged") selectGitScope("unstaged");
  };
  const selectedTurnValue = selectedTurn ? `turn:${selectedTurn.runId}` : "";
  const selectedCommitValue = selectedCommitSha !== null ? `commit:${selectedCommitSha}` : "";
  const selectedScopeValue = toolCallSelection
    ? ""
    : isGitSelection
      ? selectedCommitValue || selectedGitScope
      : selectedTurn === undefined || selectedTurn.runId === latestTurn?.runId
        ? "latest"
        : selectedTurnValue;
  const selectRepository = (key: string) => {
    if (!threadRef || !selectedTurn) return;
    useDiffPanelStore
      .getState()
      .selectTurnRepository(threadRef, selectedTurn.runId, key === ALL_REPOSITORIES ? null : key);
  };
  const selectScopeValue = (value: string) => {
    if (value === "unstaged" || value === "branch") {
      selectGitScope(value);
      useDiffPanelStore.getState().setDefaultScope(value);
    } else if (value === selectedCommitValue) {
      selectGitScope("branch");
    } else if (value.startsWith("commit:")) {
      if (panelThreadRef) {
        useDiffPanelStore
          .getState()
          .selectCommit(
            panelThreadRef,
            value.slice("commit:".length),
            gitRepository?.repositoryPath ?? null,
          );
      }
    } else if (value === "latest") {
      if (threadRef) useDiffPanelStore.getState().selectLatestTurn(threadRef);
      useDiffPanelStore.getState().setDefaultScope("latest-turn");
    } else {
      const turn = orderedTurnDiffSummaries.find((summary) => `turn:${summary.runId}` === value);
      if (turn) selectTurn(turn.runId);
    }
  };

  // Two pickers leave no room for these in a phone-width panel, where a split view cannot fit anyway.
  const hasRepositoryPicker =
    repositorySections.length > 0 || (isGitSelection && gitRepositories.length > 0);
  const narrowHeaderHidden = hasRepositoryPicker ? "@max-[30rem]/diff-header:hidden" : undefined;
  const headerRow = (
    <>
      <div
        className={cn(
          "@container/diff-refs flex min-w-0 flex-1 items-center gap-3 [-webkit-app-region:no-drag]",
          hasRepositoryPicker && (canSelectBranchBase ? "basis-64" : "basis-40"),
        )}
      >
        <DropdownMenu
          onOpenChange={(open) => {
            setScopeMenuOpen(open);
            if (!open) setOpenCommitMenu(null);
          }}
        >
          <DropdownMenuTrigger
            render={<Button size="xs" variant="secondary" />}
            className={cn(
              "max-w-full",
              headerCommitSha !== null && "min-w-0 shrink",
              hasRepositoryPicker && "min-w-14 shrink",
            )}
            aria-label={gt`Diff scope: ${{ scope: selectedScopeLabel }}`}
            data-workspace-focus-default
          >
            <span className="truncate" dir={textDirection(selectedScopeLabel)}>
              {selectedScopeLabel}
            </span>
            <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
          </DropdownMenuTrigger>
          {headerCommitSha !== null ? (
            selectedCommitUrl ? (
              <SharedTooltipTrigger
                render={
                  <a
                    href={selectedCommitUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="shrink-0 font-mono text-xs text-muted-foreground underline underline-offset-4"
                    onClick={(event) => openCommitUrl(event, selectedCommitUrl)}
                  />
                }
                label={selectedCommitUrl}
              >
                {headerCommitSha.slice(0, 7)}
              </SharedTooltipTrigger>
            ) : (
              <span className="shrink-0 font-mono text-xs text-muted-foreground">
                {headerCommitSha.slice(0, 7)}
              </span>
            )
          ) : null}
          <DropdownMenuContent align="start">
            <DropdownMenuRadioGroup value={selectedScopeValue} onValueChange={selectScopeValue}>
              {turnDiffsOnly ? null : (
                <>
                  <DropdownMenuRadioItem value="branch" closeOnClick>
                    <span>
                      <T>Changes</T>
                    </span>
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="unstaged" closeOnClick>
                    <span>
                      <T>Uncommitted</T>
                    </span>
                  </DropdownMenuRadioItem>
                </>
              )}
              {latestTurn !== undefined ? (
                <DropdownMenuRadioItem value="latest" closeOnClick>
                  <span>
                    <T>Latest turn</T>
                  </span>
                </DropdownMenuRadioItem>
              ) : null}
            </DropdownMenuRadioGroup>
            {orderedTurnDiffSummaries.length > 0 ? (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <T context="agent turn">Turn</T>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  <DropdownMenuRadioGroup
                    value={selectedTurnValue}
                    onValueChange={selectScopeValue}
                  >
                    {orderedTurnDiffSummaries.map((summary) => {
                      const turnCount = summary.checkpointTurnCount;
                      return (
                        <DropdownMenuRadioItem
                          key={summary.runId}
                          value={`turn:${summary.runId}`}
                          closeOnClick
                        >
                          <span className="flex items-center gap-2">
                            <span>
                              <T>
                                Turn <Var>{turnCount}</Var>
                              </T>
                            </span>
                            <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                              {formatShortTimestamp(summary.completedAt, settings.timestampFormat)}
                            </span>
                          </span>
                        </DropdownMenuRadioItem>
                      );
                    })}
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            ) : null}
            {turnDiffsOnly ? null : (
              <DropdownMenuSub
                onOpenChange={(open) => {
                  setOpenCommitMenu(open ? (branchCommitsQuery.data ?? null) : null);
                  if (!open || branchCommitsQuery.isPending) return;
                  // The menu keeps the list it opened with; the refreshed one shows next time.
                  branchCommitsQuery.refresh();
                }}
              >
                <DropdownMenuSubTrigger>
                  <T>Commits</T>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="max-h-80 w-96">
                  <DropdownMenuRadioGroup
                    value={selectedCommitValue}
                    onValueChange={selectScopeValue}
                  >
                    {branchCommits?.commits.map((commit) => {
                      const commitUrl = projectCommitUrl(commitLinkIdentity, commit.sha);
                      return (
                        <div
                          key={commit.sha}
                          className={cn(
                            "flex items-center rounded-sm hover:bg-accent has-data-highlighted:bg-accent has-focus-visible:bg-accent [&_[data-checked]]:bg-transparent [&_[data-highlighted]]:bg-transparent",
                            selectedCommitSha === commit.sha && "bg-foreground/[0.08]",
                          )}
                        >
                          <SharedTooltipTrigger
                            render={
                              <DropdownMenuRadioItem
                                className="min-w-0 flex-1"
                                value={`commit:${commit.sha}`}
                                closeOnClick
                              />
                            }
                            label={<div dir={textDirection(commit.subject)}>{commit.subject}</div>}
                            side="right"
                            className="max-w-80"
                          >
                            <span className="flex items-center gap-3">
                              <span
                                className="min-w-0 flex-1 truncate"
                                dir={textDirection(commit.subject)}
                              >
                                {commit.subject}
                              </span>
                              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                                <RelativeTime timestamp={commit.committedAt} />
                              </span>
                            </span>
                          </SharedTooltipTrigger>
                          {commitUrl ? (
                            <DropdownMenuItem
                              className="shrink-0"
                              render={
                                <a
                                  href={commitUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  aria-label={gt`Open commit ${{ sha: commit.sha.slice(0, 7) }}`}
                                />
                              }
                              onClick={(event) => openCommitUrl(event, commitUrl)}
                            >
                              <span className="font-mono text-xs text-muted-foreground underline underline-offset-4">
                                {commit.sha.slice(0, 7)}
                              </span>
                            </DropdownMenuItem>
                          ) : (
                            <span className="shrink-0 px-2 font-mono text-xs text-muted-foreground">
                              {commit.sha.slice(0, 7)}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </DropdownMenuRadioGroup>
                  {branchCommitsQuery.error ? (
                    <DropdownMenuItem disabled>{branchCommitsQuery.error}</DropdownMenuItem>
                  ) : !canReadFiles ? (
                    <DropdownMenuItem disabled>
                      {fileAccess.isPending
                        ? gt`Checking file access...`
                        : (fileAccess.error ?? gt`This connection cannot read local diffs.`)}
                    </DropdownMenuItem>
                  ) : branchCommits === null ? (
                    <DropdownMenuItem disabled>
                      <T>Loading commits...</T>
                    </DropdownMenuItem>
                  ) : branchCommits.commits.length === 0 ? (
                    <DropdownMenuItem disabled>
                      <T>No commits on this branch.</T>
                    </DropdownMenuItem>
                  ) : branchCommits.truncated ? (
                    <DropdownMenuItem disabled>
                      {gt`${plural(
                        { count: branchCommits.commits.length },
                        {
                          one: part`Showing latest ${{ count: branchCommits.commits.length }} commits`,
                          other: part`Showing latest ${{ count: branchCommits.commits.length }} commits`,
                        },
                      )}`}
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        {isGitSelection && gitRepositories.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button size="xs" variant="ghost-muted" />}
              className="min-w-14 max-w-48 shrink"
              aria-label={gt`Repository: ${{ name: gitRepository?.name ?? threadFolderName }}`}
            >
              <span dir={gitRepository ? "ltr" : "auto"} className="truncate">
                {gitRepository?.name ?? threadFolderName}
              </span>
              <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-80 max-w-72">
              <DropdownMenuRadioGroup
                value={gitRepository?.repositoryPath ?? THREAD_FOLDER}
                onValueChange={selectGitRepository}
              >
                {threadFolderIsRepo ? (
                  <DropdownMenuRadioItem value={THREAD_FOLDER} closeOnClick>
                    <span dir="auto" className="min-w-0 truncate">
                      {threadFolderName}
                    </span>
                  </DropdownMenuRadioItem>
                ) : null}
                {gitRepositories.map((repository) => (
                  <DropdownMenuRadioItem
                    key={repository.repositoryPath}
                    value={repository.repositoryPath}
                    closeOnClick
                  >
                    <span dir="ltr" className="min-w-0 truncate">
                      {repository.name}
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {repositorySections.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button size="xs" variant="ghost-muted" />}
              className="min-w-14 max-w-48 shrink"
              aria-label={gt`Repository: ${{ name: selectedSection?.name ?? gt`All repositories` }}`}
            >
              <span
                dir={selectedSection?.repositoryPath === null ? "auto" : "ltr"}
                className="truncate"
              >
                {selectedSection?.name ?? gt`All repositories`}
              </span>
              <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-80 max-w-72">
              <DropdownMenuRadioGroup
                value={selectedSection?.key ?? ALL_REPOSITORIES}
                onValueChange={selectRepository}
              >
                <DropdownMenuRadioItem value={ALL_REPOSITORIES} closeOnClick>
                  <span>
                    <T>All repositories</T>
                  </span>
                </DropdownMenuRadioItem>
                {repositorySections.map((section) => (
                  <DropdownMenuRadioItem key={section.key} value={section.key} closeOnClick>
                    <span className="flex min-w-0 items-center gap-3">
                      <span
                        dir={section.repositoryPath === null ? "auto" : "ltr"}
                        className="min-w-0 truncate"
                      >
                        {section.name}
                      </span>
                      {section.relativePath !== "" && section.relativePath !== section.name ? (
                        <span
                          dir="ltr"
                          className="ml-auto min-w-0 truncate text-xs text-muted-foreground"
                        >
                          {section.relativePath}
                        </span>
                      ) : null}
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {canSelectBranchBase && (
          <div
            className="flex min-w-0 max-w-full items-center gap-2 overflow-hidden text-xs text-muted-foreground"
            aria-label={gt`Comparing ${{ head: comparisonHeadRef }} against ${{ base: comparisonBaseLabel }}`}
          >
            <Tooltip>
              <TooltipTrigger
                render={
                  // Too narrow for both refs, keep the target readable and drop the head, which
                  // is the thread's own branch.
                  <span className="flex min-w-[min(3rem,calc(100%-2.75rem))] items-center gap-2 overflow-hidden @max-[20rem]/diff-refs:hidden" />
                }
              >
                <span dir="ltr" className="min-w-0 max-w-48 truncate">
                  {comparisonHeadRef}
                </span>
                <ArrowRightIcon className="size-3.5 shrink-0 opacity-70" />
              </TooltipTrigger>
              <TooltipPopup side="top" dir="ltr">
                {`${comparisonHeadRef} → ${comparisonBaseLabel}`}
              </TooltipPopup>
            </Tooltip>
            <SharedTooltipTrigger
              render={
                <span
                  aria-hidden
                  className="hidden whitespace-nowrap @max-[20rem]/diff-refs:inline"
                />
              }
              label={<bdi dir="ltr">{`${comparisonHeadRef} → ${comparisonBaseLabel}`}</bdi>}
            >
              <T>vs</T>
            </SharedTooltipTrigger>
            <Combobox
              items={baseRefItems}
              filteredItems={filteredBaseRefItems}
              value={selectedBaseRef ?? UPSTREAM_BASE_REF}
              onOpenChange={(open) => {
                setBaseRefPickerOpen(open);
                if (!open) setBaseRefQuery("");
              }}
              onValueChange={(value) => {
                if (!value) return;
                selectBranchBaseRef(value);
              }}
              autoHighlight
            >
              <ComboboxTrigger
                render={<Button variant="ghost-muted" size="xs" />}
                className="min-w-9 max-w-48 @max-[20rem]/diff-refs:shrink"
                aria-label={gt`Change comparison target. Currently ${{ base: comparisonBaseLabel }}`}
              >
                <span dir="ltr" className="min-w-0 truncate">
                  {comparisonBaseLabel}
                </span>
                <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
              </ComboboxTrigger>
              <ComboboxPopup
                align="start"
                className="w-72 min-w-0 max-w-[calc(100vw-1rem)] overflow-hidden"
              >
                <ComboboxSearchInput
                  dir="ltr"
                  pending={isLoadingBaseRefs}
                  placeholder={gt`Search refs...`}
                  value={baseRefQuery}
                  onChange={(event) => setBaseRefQuery(event.target.value)}
                />
                <div className="grid shrink-0 grid-cols-[1rem_minmax(0,1fr)] items-center gap-2 border-b border-border/70 ps-3 pe-6.5 pt-2 pb-1.5 font-medium text-3xs text-muted-foreground uppercase tracking-wide">
                  <span aria-hidden="true" />
                  <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_2rem] items-center">
                    <span>
                      <T context="git branch">Branch</T>
                    </span>
                    <span className="text-right">
                      <T context="git remote">Remote</T>
                    </span>
                  </div>
                </div>
                <ComboboxEmpty>
                  {isLoadingBaseRefs
                    ? gt`Loading refs...`
                    : baseRefsError === null && <T>No matching refs.</T>}
                </ComboboxEmpty>
                <ComboboxList className="min-w-0 overflow-x-hidden" scrollAreaClassName="max-h-64">
                  {(item: string) => {
                    if (item === UPSTREAM_BASE_REF) {
                      return (
                        <ComboboxItem
                          key={UPSTREAM_BASE_REF}
                          className="w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)]"
                          value={UPSTREAM_BASE_REF}
                        >
                          <span className="block min-w-0 truncate">{upstreamLabel}</span>
                        </ComboboxItem>
                      );
                    }
                    const choice = baseRefChoiceByItem.get(item);
                    if (!choice) return null;
                    const hasBoth = choice.local !== null && choice.remote !== null;
                    const useRemote = choice.remote?.name === item;
                    return (
                      <ComboboxItem
                        key={choice.id}
                        className="w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)]"
                        value={item}
                      >
                        <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_2rem] items-center overflow-hidden">
                          <span dir="ltr" className="block min-w-0 truncate pe-2">
                            {choice.label}
                          </span>
                          {hasBoth ? (
                            <div
                              className="flex justify-end"
                              onClick={(event) => event.stopPropagation()}
                              onPointerDown={(event) => event.stopPropagation()}
                            >
                              <Switch
                                aria-label={gt`Use remote version of ${{ ref: choice.label }}`}
                                checked={useRemote}
                                className="[--thumb-size:--spacing(3)]"
                                onCheckedChange={(checked) => {
                                  const nextRef = checked
                                    ? choice.remote?.name
                                    : choice.local?.name;
                                  if (nextRef) selectBranchBaseRef(nextRef);
                                }}
                              />
                            </div>
                          ) : choice.remote ? (
                            <SharedTooltipTrigger
                              render={
                                <span className="flex justify-end text-muted-foreground">
                                  <CheckIcon
                                    role="img"
                                    aria-label={gt`Remote only`}
                                    className="size-3"
                                  />
                                </span>
                              }
                              label={
                                <>
                                  <T>Remote only</T>
                                </>
                              }
                            />
                          ) : null}
                        </div>
                      </ComboboxItem>
                    );
                  }}
                </ComboboxList>
                {baseRefsError ? <ComboboxStatus>{baseRefsError}</ComboboxStatus> : null}
              </ComboboxPopup>
            </Combobox>
          </div>
        )}
      </div>
      <div
        className={cn(
          "ms-auto flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]",
          headerCommitSha !== null && "gap-0",
        )}
      >
        {shownFileEntries.length > 0 || (isGitSelection && selectedGitSource?.files?.length) ? (
          <span className={cn("contents", narrowHeaderHidden)}>
            <DiffStatLabel
              additions={diffLineStat.additions}
              deletions={diffLineStat.deletions}
              className="mr-1 text-2xs"
              layout="inline"
            />
          </span>
        ) : null}
        {(canRefreshGitDiff || (isGitSelection && !!gitRepositoryError)) && (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={isRefreshingDiff ? gt`Refreshing diff` : gt`Refresh diff`}
                onClick={refreshDiffFromUserAction}
              />
            }
            label={isRefreshingDiff ? gt`Refreshing diff…` : gt`Refresh diff`}
          >
            <RefreshIcon size="sm" refreshing={isRefreshingDiff} />
          </SharedTooltipTrigger>
        )}
        <SharedTooltipTrigger
          render={
            <Toggle
              aria-label={
                diffIgnoreWhitespace ? gt`Show whitespace changes` : gt`Hide whitespace changes`
              }
              variant="ghost"
              size="sm"
              pressed={diffIgnoreWhitespace}
              onPressedChange={(pressed) => {
                useDiffPanelSessionStore.getState().setIgnoreWhitespace(Boolean(pressed));
              }}
            />
          }
          label={diffIgnoreWhitespace ? gt`Show whitespace changes` : gt`Hide whitespace changes`}
        >
          <PilcrowIcon className="size-3.5" />
        </SharedTooltipTrigger>
        {testFileCount > 0 && (
          <SharedTooltipTrigger
            render={
              <Toggle
                aria-label={gt`Hide test files`}
                variant="ghost"
                size="sm"
                pressed={hideTestFiles}
                onPressedChange={(pressed) => setHideTestFiles(Boolean(pressed))}
              />
            }
            label={
              hideTestFiles
                ? gt`${plural(
                    { count: testFileCount },
                    {
                      one: part`Show ${{ count: testFileCount }} hidden test file`,
                      other: part`Show ${{ count: testFileCount }} hidden test files`,
                    },
                  )}`
                : gt`Hide test files`
            }
          >
            <FlaskConicalOffIcon className="size-3.5" />
          </SharedTooltipTrigger>
        )}
        {hasTreeDirectories && (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={allFoldersExpanded ? gt`Collapse all folders` : gt`Expand all folders`}
                onClick={() =>
                  diffFileTreeRef.current?.setAllDirectoriesExpanded(!allFoldersExpanded)
                }
              />
            }
            label={allFoldersExpanded ? gt`Collapse all folders` : gt`Expand all folders`}
          >
            {allFoldersExpanded ? (
              <ChevronsDownUpIcon className="size-3.5" />
            ) : (
              <ChevronsUpDownIcon className="size-3.5" />
            )}
          </SharedTooltipTrigger>
        )}
      </div>
    </>
  );

  return (
    <DiffPanelShell mode={mode} header={headerRow}>
      {!hasActiveContext ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
          <T>Select a thread to inspect turn diffs.</T>
        </div>
      ) : isGitSelection && gitRepositoryResolving ? (
        <DiffPanelLoadingState label={selectedPatchLoadingLabel} />
      ) : isGitSelection && gitRepositoryError ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-error">
          {gitRepositoryError}
        </div>
      ) : !isGitRepo && !hasRepositoryChanges && !toolCallSelection ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
          <T>Turn diffs are unavailable because this project is not a git repository.</T>
        </div>
      ) : !isGitSelection && !toolCallSelection && orderedTurnDiffSummaries.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
          <T>No completed turns yet.</T>
        </div>
      ) : isGitSelection && !canReadFiles ? (
        fileAccess.isPending ? (
          <DiffPanelLoadingState label={gt`Checking file access...`} />
        ) : (
          <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
            {fileAccess.error ?? gt`This connection cannot read local diffs.`}
          </div>
        )
      ) : (
        <>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
            {preview?.incomplete && (selectedPatchError || !isLoadingSelectedPatch) && (
              <p className="shrink-0 border-b border-border/70 bg-muted/40 px-3 py-1.5 text-2xs text-muted-foreground">
                {selectedPatchError
                  ? gt`Showing tracked changes. Untracked changes could not be loaded. Refresh to retry.`
                  : gt`Showing tracked changes. Checking untracked files...`}
              </p>
            )}
            {isSelectedPatchTruncated && !lazySource && (
              <p className="shrink-0 border-b border-border/70 bg-muted/40 px-3 py-1.5 text-2xs text-muted-foreground">
                {isGitSelection && selectedGitSource?.files && !preview?.incomplete
                  ? gt`This preview exceeds the size limit. Changes shown are incomplete. Totals include all changes.`
                  : gt`This preview exceeds the size limit. Changes shown are incomplete.`}
              </p>
            )}
            {omittedToolCallFiles > 0 && (
              <p className="shrink-0 border-b border-border/70 bg-muted/40 px-3 py-1.5 text-2xs text-muted-foreground">
                {gt`This tool call changed ${{ recorded: recordedToolCallFileCount }} files. The recorded patch omits ${{ omitted: omittedToolCallFiles }} of them.`}
              </p>
            )}
            {selectedPatchError && !renderablePatch && (
              <div className="px-3">
                <p className="mb-2 text-2xs text-error/80">{selectedPatchError}</p>
              </div>
            )}
            {!renderablePatch && toolCallPreview && toolCallPreview.content.length > 0 ? (
              <div className="min-h-0 flex-1 space-y-3 overflow-auto p-3 text-xs">
                <p className="text-muted-foreground">
                  <T>The provider recorded file content without a diff.</T>
                </p>
                {toolCallPreview.content.map(({ label, text }) => (
                  <div key={label} className="space-y-1">
                    <p className="text-muted-foreground">{label}</p>
                    <pre
                      className={cn(
                        "overflow-auto font-mono text-2xs",
                        wordWrap && "whitespace-pre-wrap wrap-break-word",
                      )}
                    >
                      {text === "" ? gt`Empty content.` : text}
                    </pre>
                  </div>
                ))}
              </div>
            ) : !renderablePatch && !lazySource ? (
              isLoadingSelectedPatch ? (
                <DiffPanelLoadingState label={selectedPatchLoadingLabel} />
              ) : (
                <div className="flex h-full items-center justify-center px-3 py-2 text-xs text-muted-foreground/70">
                  <p>
                    {hasNoNetChanges
                      ? gt`No net changes in this selection.`
                      : gt`No patch available for this selection.`}
                  </p>
                </div>
              )
            ) : shownFileEntries.length === 0 && testFileCount > 0 ? (
              <div className="flex h-full flex-wrap items-center justify-center gap-2 px-3 py-2 text-xs text-muted-foreground/70">
                <p>
                  {gt`${plural(
                    { count: testFileCount },
                    {
                      one: part`${{ count: testFileCount }} test file hidden`,
                      other: part`${{ count: testFileCount }} test files hidden`,
                    },
                  )}`}
                </p>
                <InlineButton onClick={() => setHideTestFiles(false)}>
                  {gt`Show test files`}
                </InlineButton>
              </div>
            ) : (lazySource || renderablePatch?.kind === "files") && !workerPoolReady ? (
              <DiffPanelLoadingState label={selectedPatchLoadingLabel} />
            ) : lazySource || renderablePatch?.kind === "files" ? (
              <div
                className="flex min-h-0 flex-1 flex-col overflow-hidden"
                onContextMenuCapture={(event) => {
                  const row = event.nativeEvent
                    .composedPath?.()
                    .find(
                      (node): node is HTMLElement =>
                        node instanceof HTMLElement && node.hasAttribute("data-item-path"),
                    );
                  const itemPath = row?.getAttribute("data-item-path")?.replaceAll("\u200b", "");
                  if (!itemPath || itemPath.endsWith("/")) return;
                  event.preventDefault();
                  openDiffFileContextMenu(itemPath, event);
                }}
              >
                {fileTreeEntries.length > 0 ? (
                  <DiffFileTree
                    ariaLabel={gt`${{ section: reviewSection.title }} files`}
                    entries={fileTreeEntries}
                    // Per thread, not per scope, so changing scope keeps folders collapsed.
                    expansionKey={panelThreadRef ? scopedThreadKey(panelThreadRef) : undefined}
                    selectedPath={openPopupFilePath ?? selectedFilePath}
                    revealRequestId={selectedFileRevealRequestId}
                    onSelectFile={openPopupFile}
                    showHeader={false}
                    treeRef={diffFileTreeRef}
                    onAllDirectoriesExpandedChange={setAllFoldersExpanded}
                  />
                ) : (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2 px-5 text-center text-xs text-muted-foreground/70">
                    <p>
                      {hideTestFiles && testFileCount > 0 ? (
                        <T>All changed files are hidden by the test file filter.</T>
                      ) : (
                        <T>No net changes in this selection.</T>
                      )}
                    </p>
                    {hideTestFiles && testFileCount > 0 ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => setHideTestFiles(false)}
                      >
                        <T>Show test files</T>
                      </Button>
                    ) : null}
                  </div>
                )}
              </div>
            ) : (
              <div className="min-h-0 flex-1 overflow-auto p-2">
                <div className="space-y-2">
                  {/* A failed edit records the provider's message when it has no patch. */}
                  {toolCallSelection && toolCallItem?.status === "failed" ? null : (
                    <p className="text-2xs text-muted-foreground/75">
                      {renderablePatch?.kind === "raw" ? renderablePatch.reason : null}
                    </p>
                  )}
                  <pre
                    className={cn(
                      "max-h-[72vh] rounded-md border border-border/70 bg-background/70 p-3 font-mono text-2xs leading-relaxed text-muted-foreground/90",
                      wordWrap
                        ? "overflow-auto whitespace-pre-wrap wrap-break-word"
                        : "overflow-auto",
                    )}
                  >
                    {renderablePatch?.kind === "raw" ? renderablePatch.text : null}
                  </pre>
                </div>
              </div>
            )}
            <DiffFilePopup
              open={openPopupFilePath !== null}
              onClose={closePopup}
              filePath={openPopupFilePath}
              onSelectFile={openPopupFile}
              entries={fileTreeEntries}
              fileEntry={
                activePopupEntry === null || activePopupFileState?.empty
                  ? null
                  : {
                      fileDiff: activePopupEntry.fileDiff,
                      filePath: resolveFileDiffPath(activePopupEntry.fileDiff),
                      fileKey: activePopupEntry.fileKey,
                      fileVersion: activePopupEntry.fileVersion,
                    }
              }
              fileStat={activePopupFileStat}
              fileState={activePopupFileState}
              isLoading={isLoadingSelectedPatch || activePopupFileIsPending}
              environmentId={activeEnvironmentId ?? undefined}
              projectId={activeProjectId ?? undefined}
              workspaceRoot={activeCwd}
              sectionId={reviewSection.id}
              sectionTitle={reviewSection.title}
              composerDraftTarget={composerDraftTarget}
              diffLayout={diffLayout}
              onDiffLayoutChange={(next) => {
                void updateClientSettings({ diffLayout: next });
              }}
              wordWrap={wordWrap}
              onWordWrapChange={setWordWrapOverride}
              ignoreWhitespace={diffIgnoreWhitespace}
              onIgnoreWhitespaceChange={(ignore) => {
                useDiffPanelSessionStore.getState().setIgnoreWhitespace(ignore);
              }}
              resolvedTheme={resolvedTheme}
              loadDiffFiles={currentLoadDiffFiles ? loadDiffFiles : undefined}
              onRetry={retry}
              onFileContextMenu={openDiffFileContextMenu}
            />
          </div>
        </>
      )}
    </DiffPanelShell>
  );
}
