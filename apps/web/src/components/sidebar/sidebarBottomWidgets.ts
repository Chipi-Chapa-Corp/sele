import type { ClientSettings } from "@t3tools/contracts/settings";
import { arrayMove } from "@dnd-kit/sortable";
import { msg } from "gt-react";

export const SIDEBAR_BOTTOM_WIDGETS = [
  { id: "usageLimits", label: msg("Usage limits"), defaultVisible: true },
  { id: "contextWindow", label: msg("Context window"), defaultVisible: false },
  {
    id: "machineLoad",
    label: msg({ context: "sidebar bottom widget: CPU, memory and disk use" })`Machine load`,
    defaultVisible: false,
  },
  {
    id: "servers",
    label: msg({ context: "sidebar bottom widget: running dev servers" })`Servers`,
    defaultVisible: false,
  },
  { id: "tasks", label: msg("Agent tasks"), defaultVisible: false },
  { id: "automations", label: msg("Automations"), defaultVisible: false },
] as const;

export type SidebarBottomWidgetId = (typeof SIDEBAR_BOTTOM_WIDGETS)[number]["id"];
export type SidebarBottomVisibility = Readonly<Record<SidebarBottomWidgetId, boolean>>;

type SidebarBottomWidget = (typeof SIDEBAR_BOTTOM_WIDGETS)[number];
type SidebarBottomVisibilitySettings = Pick<ClientSettings, "sidebarBottomWidgets">;
type SidebarBottomOrderSettings = Pick<ClientSettings, "sidebarBottomOrder">;

const DEFAULT_WIDGET_ORDER = SIDEBAR_BOTTOM_WIDGETS.map((widget) => widget.id);

export function resolveSidebarBottomVisibility(
  settings: SidebarBottomVisibilitySettings,
): SidebarBottomVisibility {
  return Object.fromEntries(
    SIDEBAR_BOTTOM_WIDGETS.map((widget) => [
      widget.id,
      settings.sidebarBottomWidgets[widget.id] ?? widget.defaultVisible,
    ]),
  ) as Record<SidebarBottomWidgetId, boolean>;
}

export function setSidebarBottomWidget(
  settings: SidebarBottomVisibilitySettings,
  widget: SidebarBottomWidget,
  visible: boolean,
): ClientSettings["sidebarBottomWidgets"] {
  const { [widget.id]: _previous, ...rest } = settings.sidebarBottomWidgets;
  return visible === widget.defaultVisible ? rest : { ...rest, [widget.id]: visible };
}

export function isDefaultSidebarBottomVisibility(visibility: SidebarBottomVisibility): boolean {
  return SIDEBAR_BOTTOM_WIDGETS.every((widget) => visibility[widget.id] === widget.defaultVisible);
}

export function resolveSidebarBottomOrder(
  settings: SidebarBottomOrderSettings,
): ReadonlyArray<SidebarBottomWidgetId> {
  const order = [
    ...new Set(
      settings.sidebarBottomOrder.filter((id): id is SidebarBottomWidgetId =>
        DEFAULT_WIDGET_ORDER.includes(id as SidebarBottomWidgetId),
      ),
    ),
  ];
  DEFAULT_WIDGET_ORDER.forEach((id, index) => {
    if (order.includes(id)) return;
    const previous = DEFAULT_WIDGET_ORDER[index - 1];
    order.splice(previous === undefined ? 0 : order.indexOf(previous) + 1, 0, id);
  });
  return order;
}

export function moveSidebarBottomWidget(
  order: ReadonlyArray<SidebarBottomWidgetId>,
  id: SidebarBottomWidgetId,
  target: SidebarBottomWidgetId,
): ClientSettings["sidebarBottomOrder"] {
  const next = arrayMove([...order], order.indexOf(id), order.indexOf(target));
  return isDefaultSidebarBottomOrder(next) ? [] : next;
}

export function isDefaultSidebarBottomOrder(order: ReadonlyArray<SidebarBottomWidgetId>): boolean {
  return order.join() === DEFAULT_WIDGET_ORDER.join();
}

export const RESET_SIDEBAR_BOTTOM_WIDGETS = {
  sidebarBottomWidgets: {},
  sidebarBottomOrder: [],
  sidebarUsageLimitsStyle: "bars" as const,
} satisfies Partial<ClientSettings>;
