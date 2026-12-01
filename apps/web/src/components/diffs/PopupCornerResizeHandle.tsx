import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  RefObject,
} from "react";

import {
  clampDiffPopupSize,
  computeCenteredPopupResize,
  type PopupSize,
} from "./diffFilePopup.logic";

/** Bottom-right grip that resizes a viewport-centered popup by pointer or arrow keys. */
export function PopupCornerResizeHandle({
  popupRef,
  savedSize,
  onResize,
  label,
  dataSlot,
}: {
  readonly popupRef: RefObject<HTMLDivElement | null>;
  readonly savedSize: PopupSize | null;
  readonly onResize: (size: PopupSize) => void;
  readonly label: string;
  readonly dataSlot: string;
}) {
  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const handle = event.currentTarget;
    const popup = popupRef.current;
    if (!popup) return;

    event.preventDefault();
    event.stopPropagation();

    const bounds = popup.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const pointerId = event.pointerId;
    let latestSize = { width: Math.round(bounds.width), height: Math.round(bounds.height) };
    let moved = false;

    handle.setPointerCapture(pointerId);

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      moved = true;
      latestSize = computeCenteredPopupResize({
        startWidth: bounds.width,
        startHeight: bounds.height,
        deltaX: moveEvent.clientX - startX,
        deltaY: moveEvent.clientY - startY,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      });
      popup.style.width = `${latestSize.width}px`;
      popup.style.height = `${latestSize.height}px`;
    };

    const onEnd = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onEnd);
      handle.removeEventListener("pointercancel", onEnd);
      handle.removeEventListener("lostpointercapture", onEnd);
      if (moved) onResize(latestSize);
    };

    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onEnd);
    handle.addEventListener("pointercancel", onEnd);
    handle.addEventListener("lostpointercapture", onEnd);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const step = event.shiftKey ? 64 : 24;
    let deltaWidth = 0;
    let deltaHeight = 0;
    switch (event.key) {
      case "ArrowRight":
        deltaWidth = step;
        break;
      case "ArrowLeft":
        deltaWidth = -step;
        break;
      case "ArrowDown":
        deltaHeight = step;
        break;
      case "ArrowUp":
        deltaHeight = -step;
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    const bounds = popupRef.current?.getBoundingClientRect();
    const baseWidth = savedSize?.width ?? bounds?.width ?? 1024;
    const baseHeight = savedSize?.height ?? bounds?.height ?? 720;
    onResize(
      clampDiffPopupSize(
        { width: baseWidth + deltaWidth, height: baseHeight + deltaHeight },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    );
  };

  return (
    <div
      role="separator"
      aria-label={label}
      tabIndex={0}
      data-slot={dataSlot}
      onPointerDown={handlePointerDown}
      onKeyDown={handleKeyDown}
      className="absolute right-1 bottom-1 z-20 flex size-4 cursor-nwse-resize touch-none items-end justify-end select-none text-muted-foreground/60 transition-colors hover:text-foreground focus-visible:text-foreground [-webkit-app-region:no-drag]"
    >
      <svg
        aria-hidden
        viewBox="0 0 12 12"
        className="size-3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
      >
        <line x1="10.5" y1="3.5" x2="3.5" y2="10.5" />
        <line x1="10.5" y1="7.5" x2="7.5" y2="10.5" />
      </svg>
    </div>
  );
}
