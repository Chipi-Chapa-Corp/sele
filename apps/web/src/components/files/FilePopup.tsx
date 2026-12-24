import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { Maximize2Icon, Minimize2Icon, PanelRightIcon, XIcon } from "lucide-react";
import { type CSSProperties, lazy, type ReactNode, Suspense, useRef, useState } from "react";

import type { DraftId } from "~/composerDraftStore";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useWorkspaceMutationId } from "~/hooks/useWorkspaceRevision";
import { cn } from "~/lib/utils";
import { useNativeTitlebarHeight } from "~/lib/windowControlsOverlay";
import { useRightPanelStore } from "~/rightPanelStore";

import { PopupCornerResizeHandle } from "../diffs/PopupCornerResizeHandle";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const FilePreviewPanel = lazy(() => import("./FilePreviewPanel"));

const FILE_POPUP_SIZE_STORAGE_KEY = "t3code:file-popup-size";
const StoredPopupSizeSchema = Schema.NullOr(
  Schema.Struct({ width: Schema.Finite, height: Schema.Finite }),
);

function PopupHeaderButton(props: {
  readonly label: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            className="shrink-0"
            size="icon-sm"
            variant="ghost"
            aria-label={props.label}
            onClick={props.onClick}
          />
        }
      >
        {props.children}
      </TooltipTrigger>
      <TooltipPopup side="bottom">{props.label}</TooltipPopup>
    </Tooltip>
  );
}

/** The file opened over `threadRef`'s chat while files open as a popup. */
export function FilePopupHost(props: {
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
  readonly projectName: string | null;
  readonly workspaceRoot: string | undefined;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly pendingSurfaceIds: ReadonlySet<string>;
  readonly onPendingChange: (relativePath: string, pending: boolean) => void;
}) {
  const gt = useGT();
  const threadKey = scopedThreadKey(props.threadRef);
  const surface = useRightPanelStore((state) =>
    state.filePopup?.threadKey === threadKey ? state.filePopup.surface : null,
  );
  const workspaceMutationId = useWorkspaceMutationId(surface !== null ? props.threadRef : null);
  const nativeTitlebarHeight = useNativeTitlebarHeight();
  const popupRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [savedSize, setSavedSize] = useLocalStorage(
    FILE_POPUP_SIZE_STORAGE_KEY,
    null,
    StoredPopupSizeSchema,
  );

  const attachment = surface?.kind === "file" ? surface.attachment : undefined;
  const workspaceReady = props.projectName !== null && Boolean(props.workspaceRoot);
  const open = surface !== null && (attachment !== undefined || workspaceReady);
  const relativePath = surface?.kind === "file" ? surface.relativePath : null;
  const title = relativePath?.split(/[\\/]/).at(-1) || props.projectName || gt`Files`;

  const popupStyle: CSSProperties | undefined =
    expanded || savedSize === null
      ? undefined
      : {
          width: `min(${savedSize.width}px, calc(100vw - 1.5rem))`,
          height: `min(${savedSize.height}px, calc(100vh - 1.5rem))`,
        };

  const headerActions = (
    <div className="flex shrink-0 items-center gap-0.5">
      <PopupHeaderButton
        label={gt`Open in right sidebar`}
        onClick={() => useRightPanelStore.getState().moveFilePopupToSidebar()}
      >
        <PanelRightIcon className="size-3.5" />
      </PopupHeaderButton>
      <PopupHeaderButton
        label={expanded ? gt`Restore size` : gt`Maximize`}
        onClick={() => setExpanded((current) => !current)}
      >
        {expanded ? <Minimize2Icon className="size-3.5" /> : <Maximize2Icon className="size-3.5" />}
      </PopupHeaderButton>
      <PopupHeaderButton
        label={gt`Close`}
        onClick={() => useRightPanelStore.getState().closeFilePopup()}
      >
        <XIcon className="size-3.5" />
      </PopupHeaderButton>
    </div>
  );

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) useRightPanelStore.getState().closeFilePopup();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop
          forceRender
          className="dialog-backdrop fixed inset-0 z-50 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0"
        />
        <DialogPrimitive.Viewport
          className={cn(
            "fixed inset-0 z-50 grid place-items-center [-webkit-app-region:no-drag]",
            expanded ? "p-0" : "p-3",
          )}
          style={
            expanded && nativeTitlebarHeight > 0
              ? { paddingTop: `${nativeTitlebarHeight}px` }
              : undefined
          }
        >
          <DialogPrimitive.Popup
            ref={popupRef}
            data-slot="file-popup"
            style={popupStyle}
            className={cn(
              "dialog-glass relative flex min-h-0 min-w-0 flex-col overflow-hidden text-popover-foreground outline-none transition-[opacity,scale] duration-150 ease-out data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0 [-webkit-app-region:no-drag]",
              expanded
                ? "size-full rounded-none border-0"
                : "h-[min(50rem,calc(100vh-2rem))] w-[min(72rem,calc(100vw-2rem))] min-h-[min(18rem,calc(100vh-1.5rem))] min-w-[min(24rem,calc(100vw-1.5rem))] max-h-[calc(100vh-1.5rem)] max-w-[calc(100vw-1.5rem)] rounded-2xl border",
            )}
          >
            <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
            {surface !== null ? (
              <Suspense fallback={null}>
                <FilePreviewPanel
                  key={`${props.environmentId}:${
                    attachment ? `attachment:${attachment.id}` : props.workspaceRoot
                  }`}
                  environmentId={props.environmentId}
                  cwd={props.workspaceRoot ?? ""}
                  projectName={props.projectName ?? ""}
                  projectId={props.projectId}
                  threadRef={props.threadRef}
                  composerDraftTarget={props.composerDraftTarget}
                  keybindings={props.keybindings}
                  availableEditors={props.availableEditors}
                  openInShortcutEnabled={open}
                  relativePath={relativePath}
                  {...(attachment ? { attachment } : {})}
                  revealLine={surface.kind === "file" ? surface.revealLine : null}
                  revealRequestId={surface.kind === "file" ? surface.revealRequestId : 0}
                  onOpenFile={(path) =>
                    useRightPanelStore.getState().openFile(props.threadRef, path)
                  }
                  onNavigateFolder={(path, folderTrail) =>
                    useRightPanelStore.getState().navigateFilePopupFolder(path, folderTrail)
                  }
                  folderTrail={surface.folderTrail}
                  onPendingChange={props.onPendingChange}
                  selectedFilePending={props.pendingSurfaceIds.has(surface.id)}
                  workspaceMutationId={workspaceMutationId}
                  headerActions={headerActions}
                />
              </Suspense>
            ) : null}
            {!expanded ? (
              <PopupCornerResizeHandle
                popupRef={popupRef}
                savedSize={savedSize}
                onResize={setSavedSize}
                label={gt`Resize file popup`}
                dataSlot="file-popup-resize-handle"
              />
            ) : null}
          </DialogPrimitive.Popup>
        </DialogPrimitive.Viewport>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
