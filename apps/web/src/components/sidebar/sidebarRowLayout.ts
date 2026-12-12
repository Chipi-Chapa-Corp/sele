import type { SidebarRowLayout, SidebarRowToken } from "@t3tools/client-runtime/thread-row-layout";

export * from "@t3tools/client-runtime/thread-row-layout";

export function shelfRowLayout(layout: SidebarRowLayout): SidebarRowLayout {
  if (layout.middle.length === 0 && layout.bottom.length === 0 && layout.keepLines.length === 0)
    return layout;
  const visible = [...layout.top, ...layout.middle, ...layout.bottom];
  return {
    ...layout,
    top: ["projectIcon", "title", "terminals", "issues", "time"].flatMap((id) =>
      visible.filter((token) => token.id === id),
    ),
    middle: [],
    bottom: [],
    keepLines: [],
  };
}

const SHARED_TEXT_CLASS_NAME = "min-w-0 max-w-max basis-0 grow-[100]";

/**
 * Text items split a crowded line evenly and give back what they don't need, so a short branch
 * keeps its full width beside a long project name. Spacers get only what the text leaves over.
 */
export function sidebarRowItemFlexClassName(token: SidebarRowToken, titleStretches: boolean) {
  switch (token.id) {
    case "spacer":
      return "min-w-0 flex-1";
    case "title":
      // A crowded line still leaves the title a few characters.
      return titleStretches
        ? "min-w-12 basis-0 grow-[100]"
        : "min-w-12 max-w-max basis-0 grow-[100]";
    case "projectName":
      return SHARED_TEXT_CLASS_NAME;
    case "branch":
    case "environment":
      return token.form === "compact" ? "shrink-0" : SHARED_TEXT_CLASS_NAME;
    default:
      return "shrink-0";
  }
}
