import { useGT } from "gt-react";
import { MessageSquareDashedIcon, SearchIcon, SquarePenIcon, XIcon } from "lucide-react";
import {
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useStore } from "zustand";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SidebarInput, SidebarMenuButton } from "../ui/sidebar";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { textDirection } from "~/textDirection";
import {
  activeSearchResultIndex,
  searchResultElementId,
  type SearchHighlight,
} from "./SidebarSearchResults";

export interface SidebarHeaderActionsProps {
  environmentFilter?: ReactNode;
  searchOpen: boolean;
  onToggleSearch: () => void;
  onNewWithoutProject: () => void;
  newWithoutProjectDisabled: boolean;
  newWithoutProjectShortcutLabel: string | null | undefined;
  onNewThread: () => void;
  newThreadDisabled: boolean;
  newThreadShortcutLabel: string | null | undefined;
}

export function SidebarHeaderActions({
  environmentFilter,
  searchOpen,
  onToggleSearch,
  onNewWithoutProject,
  newWithoutProjectDisabled,
  newWithoutProjectShortcutLabel,
  onNewThread,
  newThreadDisabled,
  newThreadShortcutLabel,
}: SidebarHeaderActionsProps) {
  const gt = useGT();
  const newWithoutProjectLabel = newWithoutProjectShortcutLabel
    ? gt`New chat without project (${{ shortcut: newWithoutProjectShortcutLabel }})`
    : gt`New chat without project`;
  const newThreadLabel = newThreadShortcutLabel
    ? gt`New thread (${{ shortcut: newThreadShortcutLabel }})`
    : gt`New thread`;

  return (
    <>
      {environmentFilter}
      <SidebarHeaderIconButton
        label={gt`Search threads`}
        tooltip={gt({ context: "search field placeholder" })`Search`}
        active={searchOpen}
        aria-expanded={searchOpen}
        className="[-webkit-app-region:no-drag]"
        onClick={onToggleSearch}
      >
        <SearchIcon />
      </SidebarHeaderIconButton>
      <SidebarHeaderIconButton
        label={gt`New chat without project`}
        tooltip={newWithoutProjectLabel}
        className="[-webkit-app-region:no-drag]"
        disabled={newWithoutProjectDisabled}
        onClick={onNewWithoutProject}
      >
        <MessageSquareDashedIcon />
      </SidebarHeaderIconButton>
      <SidebarHeaderIconButton
        label={gt`New thread`}
        tooltip={newThreadLabel}
        className="[-webkit-app-region:no-drag]"
        disabled={newThreadDisabled}
        onClick={onNewThread}
      >
        <SquarePenIcon />
      </SidebarHeaderIconButton>
    </>
  );
}

export interface SidebarThreadSearchPanelProps {
  open: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  onSearchFocus: () => void;
  onSearchKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  isSearching: boolean;
  searchResultKeys: ReadonlyArray<string>;
  searchHighlight: SearchHighlight;
  onClearSearch: () => void;
}

export function SidebarThreadSearchPanel({
  open,
  searchInputRef,
  searchQuery,
  onSearchQueryChange,
  onSearchFocus,
  onSearchKeyDown,
  isSearching,
  searchResultKeys,
  searchHighlight,
  onClearSearch,
}: SidebarThreadSearchPanelProps) {
  const gt = useGT();
  return (
    <div
      data-sidebar-search-panel=""
      data-open={open ? "true" : "false"}
      aria-hidden={!open}
      className={cn(
        "grid transition-[grid-template-rows,opacity] duration-200 ease-out",
        open ? "grid-rows-[1fr] opacity-100" : "pointer-events-none grid-rows-[0fr] opacity-0",
      )}
    >
      <div className="overflow-hidden">
        <div
          className={cn(
            "px-2 pb-1.5 pt-0.5 transition-transform duration-200 ease-out",
            open ? "translate-y-0" : "-translate-y-2",
          )}
        >
          <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70">
            <SearchIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
            <SidebarSearchInput
              open={open}
              inputRef={searchInputRef}
              query={searchQuery}
              onQueryChange={onSearchQueryChange}
              onFocus={onSearchFocus}
              onKeyDown={onSearchKeyDown}
              isSearching={isSearching}
              resultKeys={searchResultKeys}
              highlight={searchHighlight}
            />
            {isSearching ? (
              <Button
                type="button"
                size="icon-micro"
                variant="ghost-muted"
                className="shrink-0"
                tabIndex={open ? 0 : -1}
                aria-label={gt`Clear thread search`}
                onClick={() => {
                  onClearSearch();
                  searchInputRef.current?.focus();
                }}
              >
                <XIcon className="size-3" />
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

/** The part of the header that follows the highlighted result. */
function SidebarSearchInput({
  inputRef,
  open,
  ...props
}: {
  open: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  query: string;
  onQueryChange: (value: string) => void;
  onFocus: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  isSearching: boolean;
  resultKeys: ReadonlyArray<string>;
  highlight: SearchHighlight;
}) {
  const gt = useGT();
  const activeIndex = useStore(props.highlight, ({ key }) =>
    activeSearchResultIndex(props.resultKeys, key, !props.isSearching),
  );
  const resultsVisible = open && props.resultKeys.length > 0;
  return (
    // Native search inputs clear on Escape even during IME composition.
    <SidebarInput
      ref={inputRef}
      nativeInput
      type="text"
      enterKeyHint="search"
      dir={textDirection(props.query) ?? "auto"}
      tabIndex={open ? 0 : -1}
      value={props.query}
      onChange={(event) => props.onQueryChange(event.currentTarget.value)}
      onFocus={props.onFocus}
      onKeyDown={props.onKeyDown}
      placeholder={gt({ context: "search field placeholder" })`Search`}
      aria-label={gt`Search threads`}
      role="combobox"
      aria-autocomplete="list"
      aria-expanded={resultsVisible}
      aria-controls={resultsVisible ? "sidebar-thread-search-results" : undefined}
      aria-activedescendant={
        resultsVisible && activeIndex >= 0 ? searchResultElementId(activeIndex) : undefined
      }
      className="min-w-0 flex-1"
    />
  );
}

export function SidebarHeaderIconButton({
  label,
  tooltip = label,
  tooltipSide = "bottom",
  active = false,
  className,
  children,
  ...rest
}: {
  label: string;
  tooltip?: ReactNode;
  tooltipSide?: "top" | "bottom";
  active?: boolean;
  className?: string | undefined;
  children?: ReactNode;
} & Omit<
  ComponentProps<typeof SidebarMenuButton>,
  "children" | "className" | "tooltip" | "isActive" | "aria-label"
>) {
  return (
    <SharedTooltipTrigger
      render={
        <SidebarMenuButton
          size="icon"
          type="button"
          aria-label={label}
          isActive={active}
          {...rest}
          className={cn("relative size-7 shrink-0 not-pointer-fine:overflow-visible", className)}
        />
      }
      label={tooltip}
      side={tooltipSide}
    >
      {children}
      <span
        aria-hidden
        className="absolute left-1/2 top-1/2 -z-10 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
      />
    </SharedTooltipTrigger>
  );
}
