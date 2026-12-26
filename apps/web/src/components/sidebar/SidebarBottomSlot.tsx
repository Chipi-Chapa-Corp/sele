import {
  closestCenter,
  DndContext,
  DragOverlay,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, sortableKeyboardCoordinates, useSortable } from "@dnd-kit/sortable";
import type { SidebarUsageLimitsStyle } from "@t3tools/contracts/settings";
import { T, useGT, useMessages } from "gt-react";
import { GripVerticalIcon, SlidersHorizontalIcon } from "lucide-react";
import { memo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { useActiveThreadUsageStore } from "../../activeThreadUsageStore";
import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { ThreadAutomationsPanel } from "../chat/ThreadAutomationsPanel";
import { ThreadDetailsMachineLoad } from "../chat/ThreadDetailsMachineLoad";
import { ThreadDetailsTasks } from "../chat/ThreadDetailsTasks";
import { ThreadDetailsContext } from "../chat/ThreadDetailsUsage";
import { ThreadServersPanel } from "../chat/ThreadServersPanel";
import { Button } from "../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { usePortalContainer } from "../ui/portal-container";
import { useSidebar } from "../ui/sidebar";
import { SidebarUsageLimits } from "./SidebarUsageLimits";
import {
  isDefaultSidebarBottomOrder,
  isDefaultSidebarBottomVisibility,
  moveSidebarBottomWidget,
  RESET_SIDEBAR_BOTTOM_WIDGETS,
  resolveSidebarBottomOrder,
  resolveSidebarBottomVisibility,
  setSidebarBottomWidget,
  SIDEBAR_BOTTOM_WIDGETS,
  type SidebarBottomWidgetId,
} from "./sidebarBottomWidgets";

type Widget = (typeof SIDEBAR_BOTTOM_WIDGETS)[number];

export function SidebarBottomWidgetsMenuItems() {
  const gt = useGT();
  const m = useMessages();
  const visibility = useClientSettings(resolveSidebarBottomVisibility);
  const order = useClientSettings(resolveSidebarBottomOrder);
  const usageStyle = useClientSettings((settings) => settings.sidebarUsageLimitsStyle);

  return (
    <>
      <MenuGroup>
        <MenuGroupLabel>
          <T>Sidebar bottom widgets</T>
        </MenuGroupLabel>
        {SIDEBAR_BOTTOM_WIDGETS.map((widget) => (
          <MenuCheckboxItem
            key={widget.id}
            checked={visibility[widget.id]}
            onCheckedChange={(checked) =>
              updateClientSettings({
                sidebarBottomWidgets: setSidebarBottomWidget(getClientSettings(), widget, checked),
              })
            }
          >
            {m(widget.label)}
          </MenuCheckboxItem>
        ))}
      </MenuGroup>
      <MenuSeparator />
      <MenuGroup>
        <MenuGroupLabel>
          <T>Usage limits style</T>
        </MenuGroupLabel>
        <MenuRadioGroup
          value={usageStyle}
          onValueChange={(value) =>
            updateClientSettings({
              sidebarUsageLimitsStyle: value as SidebarUsageLimitsStyle,
            })
          }
        >
          <MenuRadioItem value="bars">{gt`Bars`}</MenuRadioItem>
          <MenuRadioItem value="compact">{gt`Compact`}</MenuRadioItem>
        </MenuRadioGroup>
      </MenuGroup>
      <MenuSeparator />
      <MenuItem
        disabled={
          isDefaultSidebarBottomVisibility(visibility) &&
          isDefaultSidebarBottomOrder(order) &&
          usageStyle === "bars"
        }
        onClick={() => updateClientSettings(RESET_SIDEBAR_BOTTOM_WIDGETS)}
      >
        <T>Reset to default</T>
      </MenuItem>
    </>
  );
}

const WidgetGrip = memo(function WidgetGrip(props: {
  readonly widget: Widget;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    isDragging,
    isOver,
    index,
    activeIndex,
  } = useSortable({
    id: props.widget.id,
    disabled: { draggable: props.disabled, droppable: props.disabled },
  });

  return (
    <>
      {isOver && !isDragging ? (
        <div
          data-sidebar-bottom-drop-line
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-x-2 z-10 h-0.5 rounded-full bg-primary",
            activeIndex < index ? "-bottom-px" : "-top-px",
          )}
        />
      ) : null}
      <button
        ref={(node) => {
          setNodeRef(node);
          setActivatorNodeRef(node);
        }}
        type="button"
        {...attributes}
        {...listeners}
        data-dragging={isDragging ? "" : undefined}
        aria-label={gt`Reorder ${{ item: m(props.widget.label) }}`}
        className="absolute top-1.5 left-0 z-10 flex size-4 cursor-grab items-center justify-center rounded-sm text-sidebar-muted-foreground opacity-0 transition-opacity hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing group-hover/sidebar-widget:opacity-100"
      >
        <GripVerticalIcon className="size-3" aria-hidden />
      </button>
    </>
  );
});

export function SidebarBottomSlot() {
  const gt = useGT();
  const m = useMessages();
  const usage = useActiveThreadUsageStore((state) => state.usage);
  const { isMobile, setOpenMobile } = useSidebar();
  const portalContainer = usePortalContainer();
  const visible = useClientSettings(resolveSidebarBottomVisibility);
  const order = useClientSettings(resolveSidebarBottomOrder);
  const usageStyle = useClientSettings((settings) => settings.sidebarUsageLimitsStyle);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const [dragged, setDragged] = useState<Widget | null>(null);
  const [hiddenWhileDragging, setHiddenWhileDragging] = useState<ReadonlySet<string>>(new Set());
  const listRef = useRef<HTMLDivElement>(null);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  if (!usage) return null;

  const onOpenUsage = isMobile ? () => setOpenMobile(false) : undefined;
  const blocks: Record<SidebarBottomWidgetId, ReactNode> = {
    usageLimits: visible.usageLimits ? (
      <SidebarUsageLimits {...usage} style={usageStyle} embedded onOpenUsage={onOpenUsage} />
    ) : null,
    contextWindow:
      visible.contextWindow && usage.contextWindow ? (
        <div className="py-0.5">
          <ThreadDetailsContext usage={usage.contextWindow} />
        </div>
      ) : null,
    machineLoad:
      visible.machineLoad && usage.environmentId ? (
        <div className="py-0.5">
          <ThreadDetailsMachineLoad environmentId={usage.environmentId} />
        </div>
      ) : null,
    servers:
      visible.servers && usage.isServerThread && usage.environmentId && usage.threadId ? (
        <div className="py-0.5">
          <ThreadServersPanel environmentId={usage.environmentId} threadId={usage.threadId} />
        </div>
      ) : null,
    tasks:
      visible.tasks && usage.taskList ? (
        <div className="py-0.5">
          <ThreadDetailsTasks plan={usage.taskList} compact />
        </div>
      ) : null,
    automations:
      visible.automations && usage.isServerThread && usage.environmentId && usage.threadId ? (
        <div className="py-0.5">
          <ThreadAutomationsPanel environmentId={usage.environmentId} threadId={usage.threadId} />
        </div>
      ) : null,
  };

  const shown = order
    .filter((id) => blocks[id] !== null)
    .map((id) => SIDEBAR_BOTTOM_WIDGETS.find((widget) => widget.id === id)!);

  if (shown.length === 0) return null;

  const syncHiddenWidgets = () => {
    const nodes = listRef.current?.querySelectorAll<HTMLElement>("[data-sidebar-bottom-widget-id]");
    const hidden = [...(nodes ?? [])]
      .filter((node) => node.getClientRects().length === 0)
      .map((node) => node.dataset.sidebarBottomWidgetId!);
    setHiddenWhileDragging((current) =>
      current.size === hidden.length && hidden.every((id) => current.has(id))
        ? current
        : new Set(hidden),
    );
  };

  const handleDragEnd = (event: DragEndEvent) => {
    setHiddenWhileDragging(new Set());
    setDragged(null);
    if (event.over === null || event.active.id === event.over.id) return;
    updateClientSettings({
      sidebarBottomOrder: moveSidebarBottomWidget(
        order,
        event.active.id as SidebarBottomWidgetId,
        event.over.id as SidebarBottomWidgetId,
      ),
    });
  };

  const sortableIds = shown.map((widget) => widget.id).filter((id) => !hiddenWhileDragging.has(id));
  const canReorder = sortableIds.length > 1;

  return (
    <div
      className="group/sidebar-bottom relative shrink-0 border-t border-sidebar-border px-1.5 py-1 not-has-[[data-sidebar-bottom-block]>*]:hidden"
      data-sidebar-bottom-slot
      onContextMenu={(event) => {
        const target = event.target;
        if (
          !(target instanceof Element) ||
          !event.currentTarget.contains(target) ||
          target.closest("input, textarea, [contenteditable], a[href]")
        )
          return;
        event.preventDefault();
        setMenuPosition({ x: event.clientX, y: event.clientY });
      }}
    >
      <div className="absolute -top-2.5 right-2 z-20 rounded-md border border-sidebar-border bg-sidebar opacity-0 shadow-xs transition-opacity group-hover/sidebar-bottom:opacity-100 focus-within:opacity-100">
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-micro"
                variant="ghost"
                aria-label={gt`Customize sidebar bottom widgets`}
              >
                <SlidersHorizontalIcon aria-hidden />
              </Button>
            }
          />
          <MenuPopup align="end" side="top">
            <SidebarBottomWidgetsMenuItems />
          </MenuPopup>
        </Menu>
      </div>

      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis, restrictToFirstScrollableAncestor]}
        onDragStart={(event) => {
          syncHiddenWidgets();
          setDragged(
            SIDEBAR_BOTTOM_WIDGETS.find((widget) => widget.id === event.active.id) ?? null,
          );
        }}
        onDragMove={syncHiddenWidgets}
        onDragEnd={handleDragEnd}
        onDragCancel={() => {
          setHiddenWhileDragging(new Set());
          setDragged(null);
        }}
      >
        <SortableContext items={sortableIds} strategy={() => null}>
          <div ref={listRef} className="flex flex-col">
            {shown.map((widget) => (
              <div
                key={widget.id}
                data-sidebar-bottom-widget-id={widget.id}
                data-sidebar-bottom-unit
                className={cn(
                  "group/sidebar-widget relative has-[>div:last-child:empty]:hidden has-[>button[data-dragging]]:opacity-40",
                  "not-has-[[data-sidebar-bottom-block]>*]:hidden",
                  "border-sidebar-border/70 [[data-sidebar-bottom-unit]:has([data-sidebar-bottom-block]>*)~&]:border-t",
                )}
              >
                {canReorder ? (
                  <WidgetGrip widget={widget} disabled={hiddenWhileDragging.has(widget.id)} />
                ) : null}
                <div data-sidebar-bottom-block>{blocks[widget.id]}</div>
              </div>
            ))}
          </div>
        </SortableContext>
        {createPortal(
          <DragOverlay dropAnimation={null} zIndex={100} modifiers={[restrictToVerticalAxis]}>
            {dragged ? (
              <div className="flex w-fit items-center gap-1.5 rounded-md border border-border/65 bg-popover px-2 py-1 text-xs font-medium text-foreground shadow-md">
                <GripVerticalIcon className="size-3 text-muted-foreground" aria-hidden />
                {m(dragged.label)}
              </div>
            ) : null}
          </DragOverlay>,
          portalContainer ?? document.body,
        )}
      </DndContext>

      <Menu open={menuPosition !== null} onOpenChange={(open) => !open && setMenuPosition(null)}>
        <MenuPopup
          anchor={
            menuPosition
              ? {
                  getBoundingClientRect: () => new DOMRect(menuPosition.x, menuPosition.y, 0, 0),
                }
              : undefined
          }
          align="start"
          side="top"
        >
          <SidebarBottomWidgetsMenuItems />
        </MenuPopup>
      </Menu>
    </div>
  );
}
