import { ChartNoAxesColumnIcon, GiftIcon, SettingsIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useGT } from "gt-react";
import { memo } from "react";
import { useNavigate } from "@tanstack/react-router";

import { cn } from "../../lib/utils";
import { useWrappedUnopened } from "../../state/wrappedNotice";
import { SidebarTrigger, useSidebarMobile } from "../ui/sidebar";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
  actions,
}: {
  isElectron: boolean;
  actions?: ReactNode;
}) {
  const navigate = useNavigate();
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const isWrappedUnopened = useWrappedUnopened();

  const closeMobileSidebar = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
  };

  const handleUsageClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/usage" });
  };

  const handleWrappedClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/wrapped" });
  };

  const handleSettingsClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/settings" });
  };

  return (
    <div
      className={cn(
        "relative flex h-[var(--workspace-topbar-height)] shrink-0 flex-row items-center gap-0.5 pr-3",
        isElectron && "drag-region",
      )}
    >
      <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)+1px-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
        <SidebarTrigger
          variant="ghost"
          className="relative top-auto translate-y-0"
          aria-label={gt`Toggle main sidebar`}
        />
      </div>
      <div className="relative z-10 flex h-8 min-w-0 flex-1 items-center justify-between gap-2 md:ml-[calc(var(--workspace-controls-left)+1px+var(--workspace-titlebar-control-size)+0.125rem)]">
        <div className="flex shrink-0 items-center gap-0.5">
          <SidebarHeaderIconButton
            label={gt`Settings`}
            className="[-webkit-app-region:no-drag]"
            onClick={handleSettingsClick}
          >
            <SettingsIcon />
          </SidebarHeaderIconButton>
          <SidebarHeaderIconButton
            label={gt`Usage`}
            className="[-webkit-app-region:no-drag]"
            onClick={handleUsageClick}
          >
            <ChartNoAxesColumnIcon />
          </SidebarHeaderIconButton>
          <SidebarHeaderIconButton
            label={gt`Wrapped 2026`}
            className="[-webkit-app-region:no-drag]"
            onClick={handleWrappedClick}
          >
            <GiftIcon />
            {isWrappedUnopened ? (
              <span
                aria-hidden
                className="absolute right-1 top-1 size-2 rounded-full bg-primary ring-2 ring-sidebar"
              />
            ) : null}
          </SidebarHeaderIconButton>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">{actions}</div>
      </div>
    </div>
  );
});
