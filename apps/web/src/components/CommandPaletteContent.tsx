import { useGT } from "gt-react";
import { type ComponentProps, type ReactNode, type RefObject, useRef } from "react";

import { COPY_SHORTCUT, formatShortcutLabel } from "../keybindings";
import { Command, CommandFooter, CommandInput, CommandPanel } from "./ui/command";
import { Kbd, KbdGroup } from "./ui/kbd";

/**
 * Keeps typing out of the composer behind the modal: a view that replaces another
 * mounts with focus on the body, and enabling or disabling the input moves focus
 * between it and the dialog. Focus the user put on another control stays there.
 */
function claimFocusInOpenDialog(input: HTMLInputElement, disabled: boolean, isMount: boolean) {
  const active = input.ownerDocument.activeElement;
  const dialog = input.closest<HTMLElement>('[role="dialog"]');
  const onShell = !active || active === input.ownerDocument.body || active === dialog;
  if (onShell || active === input || (isMount && dialog?.contains(active))) {
    (disabled ? dialog : input)?.focus();
  }
}

export interface PendingInputSelection {
  readonly value: string;
  readonly start: number | null;
  readonly end: number | null;
  readonly direction: "forward" | "backward" | "none" | null;
}

function restorePendingSelection(
  input: HTMLInputElement,
  pendingSelectionRef: RefObject<PendingInputSelection | null> | undefined,
) {
  const selection = pendingSelectionRef?.current;
  if (!pendingSelectionRef || !selection) return;
  pendingSelectionRef.current = null;
  if (input.value !== selection.value) return;
  input.setSelectionRange(selection.start, selection.end, selection.direction ?? undefined);
}

type CommandPaletteContentProps = Omit<ComponentProps<typeof Command>, "children"> & {
  readonly children: ReactNode;
  readonly footerTrailing?: ReactNode;
  readonly inputAccessory?: ReactNode;
  readonly inputProps: ComponentProps<typeof CommandInput>;
  readonly pendingSelectionRef?: RefObject<PendingInputSelection | null>;
  readonly panelSize?: "list" | "tall-list" | "fill";
  readonly showCopyThreadHint?: boolean;
  readonly testId?: string;
};

export function CommandPaletteContent({
  children,
  footerTrailing,
  inputAccessory,
  inputProps,
  pendingSelectionRef,
  panelSize = "list",
  showCopyThreadHint,
  testId,
  ...commandProps
}: CommandPaletteContentProps) {
  const gt = useGT();
  const inputDisabled = Boolean(inputProps.disabled);
  const mountedInputRef = useRef<HTMLInputElement | null>(null);
  return (
    <div className="contents" data-testid={testId}>
      <Command {...commandProps}>
        <div className="relative">
          <CommandInput
            autoFocus={false}
            {...inputProps}
            ref={(input) => {
              if (!input) return;
              const isMount = mountedInputRef.current !== input;
              mountedInputRef.current = input;
              restorePendingSelection(input, pendingSelectionRef);
              claimFocusInOpenDialog(input, inputDisabled || input.disabled, isMount);
            }}
          />
          {inputAccessory}
        </div>
        <CommandPanel
          className={
            panelSize === "fill"
              ? "flex min-h-0 flex-1 flex-col"
              : panelSize === "tall-list"
                ? "max-h-[min(34rem,76vh)]"
                : "flex max-h-[min(28rem,70vh)] min-h-0 flex-col"
          }
        >
          {children}
        </CommandPanel>
        {showCopyThreadHint || footerTrailing ? (
          <CommandFooter
            className={
              showCopyThreadHint
                ? "max-sm:flex-col max-sm:items-start"
                : "justify-end max-sm:flex-col max-sm:items-start"
            }
          >
            {showCopyThreadHint ? (
              // Wraps on narrow screens, so the footer would change height between rows.
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
                <KbdGroup className="max-sm:hidden">
                  <Kbd>{formatShortcutLabel(COPY_SHORTCUT)}</Kbd>
                  <span>{gt`Copy thread`}</span>
                </KbdGroup>
              </div>
            ) : null}
            {footerTrailing}
          </CommandFooter>
        ) : null}
      </Command>
    </div>
  );
}
