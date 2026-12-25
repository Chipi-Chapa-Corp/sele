import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  plaintextStorageQuestion,
  providerSignOutNote,
} from "@t3tools/client-runtime/provider-sign-in";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  providerAuthSignInUrl,
  type ProviderAuthInteraction,
  type ProviderAuthRespondInput,
  type ProviderAuthResponse,
} from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useEffectEvent, useRef, useState } from "react";
import { isWebUrl } from "@t3tools/shared/url";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { textDirection } from "../../textDirection";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { SettingsRow } from "./settingsLayout";

const ProviderAuthTerminal = lazy(() => import("./ProviderAuthTerminal"));

export function ProviderAuthenticationSection({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  readOnly,
  autoStart = false,
  inline = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider;
  readonly readOnly: boolean;
  readonly autoStart?: boolean;
  readonly inline?: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const target = { environmentId, input: { instanceId } };
  const query = useEnvironmentQuery(serverEnvironment.providerAuthState(target), useMessages());
  const commands = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, commands);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, commands);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, commands);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, commands);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, commands);
  const [methodId, setMethodId] = useState("");
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [dialogRequested, setDialogRequested] = useState(false);
  const [dismissedFlowId, setDismissedFlowId] = useState<string | null>(null);
  const { copyToClipboard: copySignInLink, isCopied: signInLinkCopied } = useCopyToClipboard({
    target: {
      target: "Provider sign-in link",
      unavailableMessage: msg("Clipboard API is unavailable while copying Provider sign-in link."),
      failureMessage: msg("Failed to copy Provider sign-in link to the clipboard."),
    },
    onCopy: () => setError(null),
    onError: () => setError(gt`Could not copy the sign-in link.`),
  });
  const { copyToClipboard: copyDeviceCode, isCopied: deviceCodeCopied } = useCopyToClipboard({
    target: {
      target: "Device code",
      unavailableMessage: msg("Clipboard API is unavailable while copying Device code."),
      failureMessage: msg("Failed to copy Device code to the clipboard."),
    },
    onCopy: () => setError(null),
    onError: () => setError(gt`Could not copy the sign-in code.`),
  });
  const pendingRef = useRef(false);
  const terminalQueue = useRef<ProviderAuthRespondInput[]>([]);
  const terminalSending = useRef(false);
  const auth = query.data;
  const interaction = auth?.interaction;
  const active =
    auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";
  const signedIn =
    provider.auth.status === "authenticated" ||
    (provider.auth.status === "unknown" && auth?.phase === "succeeded");
  const isDiscovering =
    provider.driver === "acpRegistry" &&
    !active &&
    !signedIn &&
    !query.error &&
    auth?.methods === undefined;
  const needsExternalSetup =
    !active &&
    !signedIn &&
    (provider.setup?.canAuthenticate === false ||
      (provider.driver === "acpRegistry" && auth?.methods?.length === 0));
  const usesCredentials =
    provider.driver === "antigravity" &&
    (provider.auth.type === "gemini-api-key" || provider.auth.type === "agent-platform");
  const accountDescription = active
    ? auth?.phase === "starting"
      ? (auth.message ?? (usesCredentials ? gt`Connecting…` : gt`Starting sign-in…`))
      : ((interaction ? null : auth?.message) ??
        (auth?.phase === "verifying"
          ? usesCredentials
            ? gt`Checking credentials and loading models…`
            : gt`Checking your account…`
          : interaction?.type === "terminal"
            ? gt`Complete sign-in in the terminal below.`
            : interaction?.type === "credentials"
              ? interaction.url
                ? gt`Open the sign-in page and paste the authorization code here.`
                : gt`Enter your credentials below.`
              : interaction?.type === "plaintextStorage"
                ? gt`Choose how to save your sign-in below.`
                : gt`Finish signing in in your browser.`))
    : signedIn
      ? gt`Signed in.`
      : isDiscovering
        ? gt`Discovering sign-in methods…`
        : needsExternalSetup
          ? gt`No in-app sign-in advertised. Follow the provider's docs to finish setup.`
          : usesCredentials
            ? gt`Connect on ${{ environment: environmentLabel }} to load models.`
            : gt`Sign in on ${{ environment: environmentLabel }}.`;
  const statusMessage = auth?.phase === "failed" ? auth.message : null;
  const disabled = readOnly || pending || query.error !== null || isDiscovering;
  const draftId = `${auth?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const url = providerAuthSignInUrl(auth);
  const providerName = resolveProviderInstanceDisplayName(provider);
  const currentFlowDismissed =
    dismissedFlowId !== null && auth?.flowId !== null && auth?.flowId === dismissedFlowId;
  const dialogOpen =
    !inline &&
    auth?.phase !== "succeeded" &&
    (active
      ? !currentFlowDismissed
      : dialogRequested &&
        !currentFlowDismissed &&
        (pending || error !== null || auth?.phase === "failed"));

  async function run(command: () => Promise<AtomCommandResult<unknown, unknown>>) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    let succeeded = false;
    try {
      const result = await command();
      if (result._tag === "Success") succeeded = true;
      else if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error
            ? (thrownErrorMessage(failure, m) ?? failure.message)
            : gt`Provider sign-in failed. Try again.`,
        );
      }
    } catch {
      setError(gt`Provider sign-in failed. Try again.`);
    }
    pendingRef.current = false;
    setPending(false);
    return succeeded;
  }

  function startSignIn() {
    setDismissedFlowId(null);
    if (!inline) setDialogRequested(true);
    return run(() =>
      start({
        environmentId,
        input: {
          instanceId,
          callbackMode: "client",
          ...(methodId && auth?.methods?.some((method) => method.id === methodId)
            ? { methodId }
            : {}),
        },
      }),
    );
  }

  function dismissDialog() {
    setDialogRequested(false);
    if (auth?.flowId) setDismissedFlowId(auth.flowId);
  }

  function cancelSignIn() {
    if (!auth?.flowId) {
      dismissDialog();
      return;
    }
    const flowId = auth.flowId;
    setDialogRequested(false);
    setDismissedFlowId(flowId);
    void run(() => cancel({ environmentId, input: { instanceId, flowId } }));
  }

  const startAutomatically = useEffectEvent(startSignIn);
  const startedAutomatically = useRef(false);
  const canAutoStart =
    autoStart &&
    !readOnly &&
    provider.enabled &&
    provider.installed &&
    auth?.phase === "idle" &&
    (auth.methods?.length ?? 0) > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the requested sign-in when the new instance is ready
  useEffect(() => {
    if (!canAutoStart || startedAutomatically.current) return;
    startedAutomatically.current = true;
    void startAutomatically();
  }, [canAutoStart]);

  const storageQuestion = m(
    plaintextStorageQuestion(provider.displayName ?? provider.driver, environmentLabel),
  );

  async function send(response: ProviderAuthResponse) {
    if (!auth?.flowId || !interaction) return false;
    return run(() =>
      respond({
        environmentId,
        input: { instanceId, flowId: auth.flowId!, interactionId: interaction.id, response },
      }),
    );
  }

  async function openBrowser() {
    if (!url || readOnly) return;
    if (!isWebUrl(url)) {
      setError(gt`This sign-in link is not a web address, so it was not opened.`);
      return;
    }
    const requiresConsent = interaction?.type === "browser" && interaction.requiresConsent;
    // Reserve tabs before awaiting consent; browsers block later opens.
    const pendingWindow =
      requiresConsent && !window.desktopBridge ? window.open("", "_blank") : null;
    if (pendingWindow) pendingWindow.opener = null;
    try {
      if (requiresConsent && !(await send({ type: "browser", action: "accept" }))) {
        pendingWindow?.close();
        return;
      }
      if (pendingWindow) pendingWindow.location.href = url;
      else await ensureLocalApi().shell.openExternal(url);
      setError(null);
    } catch {
      pendingWindow?.close();
      setError(gt`Could not open the sign-in page. Copy the link and open it in your browser.`);
    }
  }

  function copyLink() {
    if (!url) return;
    // Copy during the click to retain clipboard activation; consent must still be recorded before use.
    copySignInLink(url, undefined);
    if (interaction?.type === "browser" && interaction.requiresConsent) {
      void send({ type: "browser", action: "accept" });
    }
  }

  function updateDraft(name: string, value: string) {
    setDraft({ id: draftId, values: { ...values, [name]: value } });
  }

  const linkActions = url ? (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" disabled={disabled} onClick={() => void openBrowser()}>
        <ExternalLinkIcon aria-hidden />
        <T>Open sign-in page</T>
      </Button>
      <Button size="sm" variant="outline" disabled={disabled} onClick={copyLink}>
        {signInLinkCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
        {signInLinkCopied ? <T>Copied</T> : <T>Copy sign-in link</T>}
      </Button>
    </div>
  ) : null;

  const callbackForm =
    url && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction) ? (
      <form
        className="grid gap-2 text-sm leading-normal"
        onSubmit={(event) => {
          event.preventDefault();
          if (!auth?.flowId || !values.callback?.trim()) return;
          void run(() =>
            complete({
              environmentId,
              input: { instanceId, flowId: auth.flowId!, callbackUrl: values.callback! },
            }),
          ).then((sent) => {
            if (sent) setDraft({ id: "", values: {} });
          });
        }}
      >
        <label
          htmlFor={`provider-callback-${instanceId}`}
          className="text-xs text-muted-foreground"
        >
          {/* Claude Code's remote sign-in ends on claude.ai's code page, not a localhost URL. */}
          {provider.driver === "claudeAgent" ? (
            gt`Paste the code`
          ) : (
            <T>If the final localhost page does not load, paste its full URL here.</T>
          )}
        </label>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="min-w-0 flex-1">
            <Input
              id={`provider-callback-${instanceId}`}
              type={provider.driver === "claudeAgent" ? "password" : "url"}
              autoFocus={!inline}
              autoComplete="off"
              value={values.callback ?? ""}
              disabled={disabled}
              maxLength={16_384}
              onChange={(event) => updateDraft("callback", event.target.value)}
            />
          </div>
          <Button type="submit" variant="outline" disabled={disabled || !values.callback?.trim()}>
            <T>Continue</T>
          </Button>
        </div>
      </form>
    ) : null;

  const activeBody = (
    <div className="grid gap-4">
      {(auth?.phase === "starting" || auth?.phase === "verifying" || (!active && pending)) &&
      !url &&
      !interaction ? (
        <div className="flex items-center gap-2.5 py-2 text-sm text-muted-foreground">
          <Spinner className="size-4 shrink-0" />
          <span role="status">
            {active
              ? accountDescription
              : usesCredentials
                ? gt`Connecting…`
                : gt`Starting sign-in…`}
          </span>
        </div>
      ) : null}
      {linkActions}
      {interaction?.type === "deviceCode" ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 px-3.5 py-2.5">
          <p className="text-sm text-muted-foreground">
            <T>
              Enter code{" "}
              <code className="select-all font-mono text-base font-medium tracking-wider text-foreground">
                <Var>{interaction.userCode}</Var>
              </code>{" "}
              in your browser.
            </T>
          </p>
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => copyDeviceCode(interaction.userCode, undefined)}
          >
            {deviceCodeCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
            {deviceCodeCopied ? <T>Copied</T> : <T>Copy code</T>}
          </Button>
        </div>
      ) : null}
      {interaction?.type === "terminal" ? (
        <Suspense
          fallback={
            <p className="text-xs text-muted-foreground">
              <T>Loading sign-in terminal…</T>
            </p>
          }
        >
          <ProviderAuthTerminal
            key={`${auth?.flowId}:${interaction.id}`}
            output={interaction.output}
            outputOffset={interaction.outputOffset}
            onResponse={(response) => {
              if (readOnly || !auth?.flowId) return;
              for (let offset = 0; offset < Math.max(1, response.data.length); offset += 4_096) {
                terminalQueue.current.push({
                  instanceId,
                  flowId: auth.flowId,
                  interactionId: interaction.id,
                  response: {
                    ...response,
                    data: response.data.slice(offset, offset + 4_096),
                  },
                });
              }
              if (terminalSending.current) return;
              terminalSending.current = true;
              void (async () => {
                while (terminalQueue.current.length > 0) {
                  const input = terminalQueue.current.shift()!;
                  const result = await respond({ environmentId, input });
                  if (result._tag !== "Success") {
                    terminalQueue.current = [];
                    if (!isAtomCommandInterrupted(result))
                      setError(gt`The provider sign-in terminal is no longer available.`);
                    break;
                  }
                }
              })()
                .catch(() => {
                  terminalQueue.current = [];
                  setError(gt`Could not send input to the provider sign-in terminal.`);
                })
                .finally(() => {
                  terminalSending.current = false;
                });
            }}
          />
        </Suspense>
      ) : null}
      {interaction?.type === "credentials" ? (
        <ProviderAuthCredentialsForm
          key={draftId}
          fields={interaction.fields}
          disabled={disabled}
          autoFocus={!inline}
          onSubmit={(credentials) => send({ type: "credentials", values: credentials })}
        />
      ) : null}
      {interaction?.type === "plaintextStorage" ? (
        <div className="grid gap-2 text-sm text-muted-foreground">
          <p dir={textDirection(storageQuestion)}>{storageQuestion}</p>
          <ProviderAuthPlaintextChoice
            size="sm"
            disabled={disabled}
            onChoose={(allow) => void send({ type: "plaintextStorage", allow })}
          />
        </div>
      ) : null}
      {callbackForm}
      {error || query.error || statusMessage ? (
        <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">
          {error ?? query.error ?? statusMessage}
        </p>
      ) : null}
    </div>
  );

  const hasInlineBody =
    inline &&
    (interaction?.type === "terminal" ||
      interaction?.type === "credentials" ||
      interaction?.type === "plaintextStorage" ||
      interaction?.type === "deviceCode" ||
      (url && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction)) ||
      error ||
      query.error);

  return (
    <>
      <SettingsRow
        title={gt`Account`}
        description={
          signedIn && !active && provider.auth.email?.trim() ? (
            <span>
              <T>
                Signed in as{" "}
                <RedactedSensitiveText
                  key={provider.auth.email}
                  value={provider.auth.email}
                  ariaLabel={gt`Toggle account email visibility`}
                  revealTooltip={gt`Click to reveal email`}
                  hideTooltip={gt`Click to hide email`}
                  className="max-w-full truncate"
                />
              </T>
            </span>
          ) : (
            <span role="status">{accountDescription}</span>
          )
        }
        status={
          statusMessage && !dialogOpen ? (
            <p role="status" className="[overflow-wrap:anywhere]">
              {statusMessage}
            </p>
          ) : undefined
        }
        control={
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {!active && (auth?.methods?.length ?? 0) > 1 ? (
              <Select
                value={auth?.methods?.some((method) => method.id === methodId) ? methodId : ""}
                disabled={disabled}
                onValueChange={(value) => setMethodId(value ?? "")}
              >
                <SelectTrigger
                  size="sm"
                  aria-label={gt`Sign-in method`}
                  className="w-auto min-w-44!"
                >
                  <SelectValue>
                    {auth?.methods?.find((method) => method.id === methodId)?.name ??
                      gt`Provider default`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="">
                    <T>Provider default</T>
                  </SelectItem>
                  {auth?.methods?.map((method) => (
                    <SelectItem key={method.id} value={method.id}>
                      {method.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : null}
            {inline ? linkActions : null}
            {!inline && active && !dialogOpen ? (
              <Button
                size="sm"
                variant="outline"
                disabled={disabled}
                onClick={() => {
                  setDismissedFlowId(null);
                  setDialogRequested(true);
                }}
              >
                <T>Continue</T>
              </Button>
            ) : null}
            {needsExternalSetup && provider.setup?.documentationUrl ? (
              <Button
                size="sm"
                variant="outline"
                render={
                  <a href={provider.setup.documentationUrl} target="_blank" rel="noreferrer" />
                }
              >
                <T>Open docs</T>
              </Button>
            ) : active && auth?.flowId ? (
              <Button
                size="sm"
                variant="ghost-muted"
                aria-label={gt`Cancel sign-in`}
                disabled={disabled}
                onClick={cancelSignIn}
              >
                <T>Cancel</T>
              </Button>
            ) : !active && !needsExternalSetup && provider.setup?.canAuthenticate !== false ? (
              <Button
                size="sm"
                variant="outline"
                disabled={disabled || !provider.enabled || !provider.installed || !auth}
                onClick={() => void startSignIn()}
              >
                {signedIn
                  ? gt`Change account`
                  : auth?.phase === "failed" || auth?.phase === "cancelled"
                    ? usesCredentials
                      ? gt`Retry connection`
                      : gt`Retry sign-in`
                    : usesCredentials
                      ? gt`Connect`
                      : gt`Sign in`}
              </Button>
            ) : null}
            {!active && signedIn && (provider.auth.canLogout ?? provider.setup?.canAuthenticate) ? (
              <Button
                size="sm"
                variant="ghost-muted"
                disabled={disabled}
                onClick={() => {
                  const question = gt`Sign out of ${{ provider: provider.displayName ?? provider.driver }} on ${{ environment: environmentLabel }}? This stops running threads that share this sign-in. Thread history is kept.`;
                  const note = providerSignOutNote(provider, environmentLabel);
                  void ensureLocalApi()
                    .dialogs.confirm(note === null ? question : `${question} ${m(note)}`)
                    .then((confirmed) => {
                      if (confirmed) void run(() => logout(target));
                    });
                }}
              >
                <T>Sign out</T>
              </Button>
            ) : null}
          </div>
        }
      >
        {hasInlineBody ? <div className="py-2">{activeBody}</div> : null}
        {!inline && !dialogOpen && (error || query.error) ? (
          <p role="alert" className="py-2 text-xs text-destructive">
            {error ?? query.error}
          </p>
        ) : null}
      </SettingsRow>
      {!inline ? (
        <Dialog
          open={dialogOpen}
          onOpenChange={(open) => {
            if (!open) dismissDialog();
          }}
        >
          <WizardPopup size="wide">
            <WizardHeader title={providerName} description={accountDescription} />
            <WizardPanel>{activeBody}</WizardPanel>
            <WizardFooter>
              {active || pending ? (
                <>
                  <Button variant="ghost-muted" disabled={disabled} onClick={cancelSignIn}>
                    <T>Cancel</T>
                  </Button>
                  <Button variant="outline" onClick={dismissDialog}>
                    <T>Finish later</T>
                  </Button>
                </>
              ) : (
                <>
                  <Button variant="outline" onClick={dismissDialog}>
                    <T>Cancel</T>
                  </Button>
                  <Button disabled={disabled} onClick={() => void startSignIn()}>
                    {usesCredentials ? gt`Retry connection` : gt`Retry sign-in`}
                  </Button>
                </>
              )}
            </WizardFooter>
          </WizardPopup>
        </Dialog>
      ) : null}
    </>
  );
}

/** Whether the provider may save the sign-in in a file without encryption. */
export function ProviderAuthPlaintextChoice({
  size,
  disabled,
  onChoose,
}: {
  readonly size: "xs" | "sm";
  readonly disabled: boolean;
  readonly onChoose: (allow: boolean) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size={size} variant="outline" disabled={disabled} onClick={() => onChoose(true)}>
        <T>Save without encryption</T>
      </Button>
      <Button size={size} variant="ghost" disabled={disabled} onClick={() => onChoose(false)}>
        <T>Don't save</T>
      </Button>
    </div>
  );
}

type CredentialsInteraction = Extract<ProviderAuthInteraction, { type: "credentials" }>;

/**
 * The fields a provider asks for to sign in, such as an API key. Mount it with a key per
 * interaction so a new request starts empty. `onSubmit` resolves true once the provider took
 * the values, which clears the form.
 */
export function ProviderAuthCredentialsForm({
  fields,
  disabled,
  submitLabel,
  autoFocus = false,
  onSubmit,
}: {
  readonly fields: CredentialsInteraction["fields"];
  readonly disabled: boolean;
  // Defaults to Connect.
  readonly submitLabel?: string;
  readonly autoFocus?: boolean;
  readonly onSubmit: (values: Record<string, string>) => Promise<boolean>;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const singleField = fields.length === 1 ? fields[0] : null;
  if (singleField) {
    return (
      <form
        className="grid gap-2 text-sm leading-normal"
        onSubmit={(event) => {
          event.preventDefault();
          void onSubmit(values).then((sent) => {
            if (sent) setValues({});
          });
        }}
      >
        <label
          className="text-xs text-muted-foreground"
          htmlFor={`provider-cred-${singleField.name}`}
        >
          {singleField.label}
        </label>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="min-w-0 flex-1">
            <Input
              id={`provider-cred-${singleField.name}`}
              type={singleField.secret ? "password" : "text"}
              autoFocus={autoFocus}
              autoComplete="off"
              value={values[singleField.name] ?? ""}
              disabled={disabled}
              maxLength={16_384}
              onChange={(event) => setValues({ ...values, [singleField.name]: event.target.value })}
            />
          </div>
          <Button
            type="submit"
            variant="outline"
            disabled={disabled || !(values[singleField.name] ?? "").trim()}
          >
            {submitLabel ?? <T>Connect</T>}
          </Button>
        </div>
      </form>
    );
  }
  return (
    <form
      className="grid gap-2 py-2 text-sm leading-normal"
      onSubmit={(event) => {
        event.preventDefault();
        void onSubmit(values).then((sent) => {
          if (sent) setValues({});
        });
      }}
    >
      {fields.map((field, index) => (
        <label key={field.name} className="grid gap-1">
          {field.label}
          <Input
            size="sm"
            type={field.secret ? "password" : "text"}
            autoFocus={autoFocus && index === 0}
            autoComplete="off"
            value={values[field.name] ?? ""}
            disabled={disabled}
            maxLength={16_384}
            onChange={(event) => setValues({ ...values, [field.name]: event.target.value })}
          />
        </label>
      ))}
      <Button type="submit" size="sm" variant="outline" className="w-fit" disabled={disabled}>
        {submitLabel ?? <T>Connect</T>}
      </Button>
    </form>
  );
}
