import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { finishOpenRouterSignIn, startOpenRouterSignIn } from "@t3tools/client-runtime/voice-input";
import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useId, useState } from "react";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { OpenRouterIcon } from "../Icons";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "starting" }
  | { readonly kind: "code"; readonly state: string; readonly url: string };

/**
 * Headless sign-in with OpenRouter: returns a copyable authorization URL and accepts the one-time
 * code OpenRouter shows once the user approves access.
 */
export function OpenRouterSignIn({
  prepared,
  disabled,
  onSignedIn,
}: {
  readonly prepared: PreparedConnection;
  readonly disabled?: boolean;
  readonly onSignedIn: () => void;
}) {
  const gt = useGT();
  const codeId = useId();
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onCopy: () => setError(""),
    onError: () => setError(gt`Could not copy the sign-in link.`),
  });

  const start = async () => {
    setError("");
    setPhase({ kind: "starting" });
    try {
      const signIn = await runEnvironmentSpeech(startOpenRouterSignIn(prepared));
      setPhase({ kind: "code", state: signIn.state, url: signIn.authorizationUrl });
    } catch {
      setError(gt`Couldn’t start signing in with OpenRouter. Try again.`);
      setPhase({ kind: "idle" });
    }
  };

  const finish = async (state: string) => {
    setError("");
    try {
      await runEnvironmentSpeech(finishOpenRouterSignIn(prepared, state, code.trim()));
      onSignedIn();
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : gt`OpenRouter didn’t accept this code. Sign in again.`,
      );
    }
  };

  if (phase.kind === "code")
    return (
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (code.trim()) void finish(phase.state);
        }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => void ensureLocalApi().shell.openExternal(phase.url)}
          >
            <ExternalLinkIcon aria-hidden />
            <T>Open sign-in page</T>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={disabled}
            onClick={() => copyToClipboard(phase.url, undefined)}
          >
            {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
            {isCopied ? <T>Copied</T> : <T>Copy sign-in link</T>}
          </Button>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={codeId}>{gt`Code from OpenRouter`}</Label>
          <div className="flex gap-2">
            <Input
              id={codeId}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              value={code}
              disabled={disabled}
              onChange={(event) => setCode(event.target.value)}
            />
            <Button type="submit" variant="outline" disabled={disabled || !code.trim()}>
              {gt`Finish`}
            </Button>
          </div>
        </div>
        {error && (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        <OrPasteKey />
      </form>
    );

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <Button
          type="button"
          variant="outline"
          disabled={disabled || phase.kind === "starting"}
          onClick={() => void start()}
        >
          <OpenRouterIcon aria-hidden />
          {gt`Sign in with OpenRouter`}
        </Button>
      </div>
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      <OrPasteKey />
    </div>
  );
}

/** Separates signing in from the key field below it, which is the other way to set up OpenRouter. */
function OrPasteKey() {
  const gt = useGT();
  return (
    <p className="flex items-center gap-3 text-xs text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">
      {gt`or paste an API key`}
    </p>
  );
}
