import type {
  ComputerUseBackend,
  ComputerUseMode,
  ComputerUseModeAvailability,
  ComputerUseSettingsRequest,
  ComputerUseSettingsState,
  PairedBrowser,
  PairedBrowserSettingsRequest,
  PairedBrowserSettingsState,
} from "@t3tools/contracts/pairedBrowser";
import { T, useGT, Var } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "../ui/button";
import { Radio, RadioGroup } from "../ui/radio-group";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type ConnectionAction = PairedBrowserSettingsRequest["action"];
type ComputerAction = ComputerUseSettingsRequest["action"];

function modesEqual(
  a: ReadonlyArray<ComputerUseModeAvailability> | undefined,
  b: ReadonlyArray<ComputerUseModeAvailability> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i];
    const right = b[i];
    if (
      !left ||
      !right ||
      left.mode !== right.mode ||
      left.available !== right.available ||
      left.reason !== right.reason
    ) {
      return false;
    }
  }
  return true;
}

function ConnectedBackendStatus({ backend }: { backend: ComputerUseBackend | undefined }) {
  switch (backend) {
    case "portal":
      return <T>Connected (Wayland portal)</T>;
    case "x11":
      return <T>Connected (X11)</T>;
    case "transient-seat":
      return <T>Connected (Wayland separate seat)</T>;
    case "isolated-wayland":
      return <T>Connected (Own Wayland desktop)</T>;
    case "isolated-x11":
      return <T>Connected (Own X11 desktop)</T>;
    case "macos":
      return <T>Connected (macOS)</T>;
    case "windows":
      return <T>Connected (Windows)</T>;
    default:
      return <T>Connected</T>;
  }
}

function ModeOptionCopy({ mode }: { mode: ComputerUseMode }) {
  switch (mode) {
    case "current-desktop":
      return (
        <>
          <span className="text-xs font-medium text-foreground">
            <T>Current desktop</T>
          </span>
          <span className="text-xs text-muted-foreground">
            <T>Shares your active desktop. Moves your pointer and focus.</T>
          </span>
        </>
      );
    case "current-desktop-seat":
      return (
        <>
          <span className="text-xs font-medium text-foreground">
            <T>Current desktop (separate seat)</T>
          </span>
          <span className="text-xs text-muted-foreground">
            <T>Uses an independent Wayland seat so your pointer stays free.</T>
          </span>
        </>
      );
    case "isolated-desktop":
      return (
        <>
          <span className="text-xs font-medium text-foreground">
            <T>Own desktop</T>
          </span>
          <span className="text-xs text-muted-foreground">
            <T>Runs a separate headless desktop with its own pointer and windows.</T>
          </span>
        </>
      );
  }
}

function BrowserConnection({ browser }: { browser: PairedBrowser }) {
  const gt = useGT();
  const [state, setState] = useState<PairedBrowserSettingsState>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const revision = useRef(0);
  const bridge = window.desktopBridge?.pairedBrowserSettings;
  const name = { chrome: "Chrome", opera: "Opera", firefox: "Firefox" }[browser];
  const extensionsUrl = `${browser}://extensions`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Extension handshakes happen outside React. Poll the local IPC connection only while this settings row is mounted.
  useEffect(() => {
    if (!bridge) return;
    let mounted = true;
    let reading = false;
    const refresh = async () => {
      if (reading || revision.current % 2 !== 0) return;
      reading = true;
      const startedAt = revision.current;
      const next = await bridge({ browser, action: "status" }).catch(
        (): PairedBrowserSettingsState => ({ status: "error" }),
      );
      reading = false;
      if (mounted && startedAt === revision.current) {
        setState((previous) =>
          previous?.status === next.status && previous.message === next.message ? previous : next,
        );
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2000);
    return () => {
      mounted = false;
      window.clearInterval(timer);
    };
  }, [bridge, browser]);

  const run = async (action: ConnectionAction) => {
    if (!bridge || revision.current % 2 !== 0) return;
    revision.current += 1;
    setBusy(true);
    setNotice("");
    setError("");
    const failed = gt`Could not change the browser connection.`;
    const next = await bridge({ browser, action }).catch((): PairedBrowserSettingsState => ({
      status: "error",
      message: failed,
    }));
    revision.current += 1;
    setBusy(false);
    if (next.status === "error") {
      setError(next.message ?? failed);
      return;
    }
    setState(next);
    if (action === "copyAddress") setNotice(gt`Pairing address copied.`);
    if (action === "showExtension" && browser === "firefox") {
      setNotice(gt`Revealed ${{ file: "sele-firefox-addon.xpi" }} in your file manager.`);
    }
  };

  const status = state?.status;
  const hasAddress = status === "waiting" || status === "connected";
  return (
    <div role="group" aria-label={name} className="space-y-2 px-3 py-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-medium">{name}</span>
        <span role="status" className="text-xs text-muted-foreground">
          {status === "connected" ? (
            <T>Connected</T>
          ) : status === "waiting" ? (
            <T>Waiting for the extension</T>
          ) : status === "disabled" ? (
            <T>Disconnected</T>
          ) : status === "error" ? (
            <T>Connection needs attention</T>
          ) : (
            <T>Checking connection…</T>
          )}
        </span>
      </div>
      {status === "waiting" ? (
        <p className="text-xs text-muted-foreground">
          {browser === "firefox" ? (
            <T>
              Install <Var>{"sele-firefox-addon.xpi"}</Var> in Firefox or Zen by dragging it onto a
              browser window (or via <Var>{"about:addons"}</Var> → Install Add-on From File), then
              open Sele Browser Connection and paste the pairing address.
            </T>
          ) : (
            <T>
              In <Var>{extensionsUrl}</Var>, enable Developer mode and load the bundled extension
              folder. Open Sele Browser Connection and paste the pairing address.
            </T>
          )}
        </p>
      ) : null}
      {error || state?.message ? (
        <p role="alert" className="text-xs text-destructive">
          {error || state?.message}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="text-xs text-muted-foreground">
          {notice}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {hasAddress ? (
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void run("copyAddress")}
            >
              <T>Copy pairing address</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void run("showExtension")}
            >
              {browser === "firefox" ? <T>Show add-on (.xpi)</T> : <T>Open extension folder</T>}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void run("disconnect")}
            >
              <T>Disconnect</T>
            </Button>
          </>
        ) : (
          <Button
            size="sm"
            variant="outline"
            disabled={busy || state === undefined}
            onClick={() => void run("pair")}
          >
            <T>
              Pair <Var>{name}</Var>
            </T>
          </Button>
        )}
      </div>
    </div>
  );
}

function DesktopSharingConnection() {
  const gt = useGT();
  const [state, setState] = useState<ComputerUseSettingsState>();
  const [selectedMode, setSelectedMode] = useState<ComputerUseMode>("current-desktop");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const revision = useRef(0);
  const bridge = window.desktopBridge?.computerUseSettings;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Portal session termination arrives asynchronously from the host desktop.
  useEffect(() => {
    if (!bridge) return;
    let mounted = true;
    let reading = false;
    const refresh = async () => {
      if (reading || revision.current % 2 !== 0) return;
      reading = true;
      const startedAt = revision.current;
      const next = await bridge({ action: "status" }).catch((): ComputerUseSettingsState => ({
        status: "error",
      }));
      reading = false;
      if (mounted && startedAt === revision.current) {
        setState((previous) =>
          previous?.status === next.status &&
          previous.mode === next.mode &&
          previous.backend === next.backend &&
          previous.message === next.message &&
          modesEqual(previous.modes, next.modes)
            ? previous
            : next,
        );
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2000);
    return () => {
      mounted = false;
      window.clearInterval(timer);
    };
  }, [bridge]);

  if (!bridge) return null;

  const modes = state?.modes ?? [];
  const activeMode = state?.mode ?? selectedMode;
  const activeModeInfo = modes.find((entry) => entry.mode === activeMode);
  const effectiveMode =
    activeModeInfo?.available === false
      ? (modes.find((entry) => entry.available)?.mode ?? activeMode)
      : activeMode;
  const canConnect =
    modes.length === 0 || (modes.find((entry) => entry.mode === effectiveMode)?.available ?? false);

  const run = async (action: ComputerAction) => {
    if (revision.current % 2 !== 0) return;
    revision.current += 1;
    setBusy(true);
    setError("");
    const failed = gt`Could not change desktop sharing.`;
    const request: ComputerUseSettingsRequest =
      action === "connect" ? { action, mode: effectiveMode } : { action };
    const next = await bridge(request).catch((): ComputerUseSettingsState => ({
      status: "error",
      message: failed,
    }));
    revision.current += 1;
    setBusy(false);
    if (next.status === "error") {
      setError(next.message ?? failed);
      setState(next);
      return;
    }
    setState(next);
  };

  const status = state?.status;
  const isLocked = status === "connected" || status === "connecting";
  return (
    <div role="group" aria-label={gt`Desktop sharing`} className="space-y-2 px-3 py-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-medium">
          <T>Desktop sharing</T>
        </span>
        <span role="status" className="text-xs text-muted-foreground">
          {status === "connected" ? (
            <ConnectedBackendStatus backend={state?.backend} />
          ) : status === "connecting" ? (
            <T>Waiting for desktop permission…</T>
          ) : status === "disconnected" ? (
            <T>Disconnected</T>
          ) : status === "error" ? (
            <T>Connection needs attention</T>
          ) : (
            <T>Checking connection…</T>
          )}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">
        <T>Share your desktop with agents for native computer use.</T>
      </p>
      {modes.length > 1 ? (
        <RadioGroup
          aria-label={gt`Desktop sharing mode`}
          disabled={isLocked || busy}
          value={effectiveMode}
          onValueChange={(value) => {
            if (
              value === "current-desktop" ||
              value === "current-desktop-seat" ||
              value === "isolated-desktop"
            ) {
              setSelectedMode(value);
            }
          }}
        >
          {modes.map((entry) => (
            <label
              key={entry.mode}
              className="flex items-start gap-2.5 text-left data-[disabled=true]:opacity-60"
              data-disabled={!entry.available || isLocked}
            >
              <div className="pt-0.5">
                <Radio value={entry.mode} disabled={!entry.available || isLocked || busy} />
              </div>
              <div className="flex flex-col gap-0.5">
                <ModeOptionCopy mode={entry.mode} />
                {!entry.available && entry.reason ? (
                  <span className="text-xs text-muted-foreground">{entry.reason}</span>
                ) : null}
              </div>
            </label>
          ))}
        </RadioGroup>
      ) : null}
      {error || state?.message ? (
        <p role="alert" className="text-xs text-destructive">
          {error || state?.message}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {isLocked ? (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run("disconnect")}>
            <T>Disconnect</T>
          </Button>
        ) : (
          <Button
            size="sm"
            variant="outline"
            disabled={busy || state === undefined || !canConnect}
            onClick={() => void run("connect")}
          >
            <T>Share desktop</T>
          </Button>
        )}
      </div>
    </div>
  );
}

export function PairedBrowsersSetting() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  if (!window.desktopBridge?.pairedBrowserSettings) return null;
  return (
    <SettingsRow
      {...searchableSetting("paired-browsers")}
      description={gt`Let agents inspect and automate tabs in your regular Chrome, Opera, or Firefox profile, or control your shared desktop.`}
    >
      <div className="divide-y overflow-hidden rounded-lg border">
        <BrowserConnection browser="chrome" />
        <BrowserConnection browser="opera" />
        <BrowserConnection browser="firefox" />
        <DesktopSharingConnection />
      </div>
    </SettingsRow>
  );
}
