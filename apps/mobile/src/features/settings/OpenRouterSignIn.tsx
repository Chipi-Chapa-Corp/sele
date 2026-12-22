import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { finishOpenRouterSignIn, startOpenRouterSignIn } from "@t3tools/client-runtime/voice-input";
import * as Clipboard from "expo-clipboard";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { TextInput, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import { Button } from "../../components/ui/Button";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { runSpeech } from "../voice-input/voiceDestination";

type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "starting" }
  | { readonly kind: "code"; readonly state: string; readonly url: string };

/**
 * Headless sign-in with OpenRouter: returns a copyable sign-in URL and accepts the one-time code
 * OpenRouter shows once the user approves access.
 */
export function OpenRouterSignIn({
  prepared,
  onSignedIn,
}: {
  readonly prepared: PreparedConnection;
  readonly onSignedIn: () => void;
}) {
  const gt = useGT();
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");

  const start = async () => {
    setError("");
    setCopied(false);
    setPhase({ kind: "starting" });
    const signIn = await runSpeech(startOpenRouterSignIn(prepared)).catch(() => null);
    if (!signIn) {
      setError(gt`Couldn’t start signing in with OpenRouter. Try again.`);
      setPhase({ kind: "idle" });
      return;
    }
    setPhase({ kind: "code", state: signIn.state, url: signIn.authorizationUrl });
  };

  const finish = async (state: string) => {
    setError("");
    try {
      await runSpeech(finishOpenRouterSignIn(prepared, state, code.trim()));
      onSignedIn();
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : gt`OpenRouter didn’t accept this code. Sign in again.`,
      );
    }
  };

  return (
    <View className="gap-3">
      {phase.kind === "code" ? (
        <>
          <View className="flex-row flex-wrap gap-2">
            <Button
              label={gt`Open sign-in page`}
              tone="contrast"
              size="compact"
              onPress={() => {
                void tryOpenExternalUrl(phase.url, "provider-auth").then((opened) => {
                  if (!opened) setError(gt`Could not open the sign-in page.`);
                });
              }}
            />
            <Button
              label={copied ? gt`Copied` : gt`Copy sign-in link`}
              size="compact"
              onPress={() => {
                void Clipboard.setStringAsync(phase.url).then(
                  () => {
                    setError("");
                    setCopied(true);
                  },
                  () => setError(gt`Could not copy the sign-in link.`),
                );
              }}
            />
          </View>
          <TextInput
            accessibilityLabel={gt`Code from OpenRouter`}
            placeholder={gt`Code from OpenRouter`}
            autoCapitalize="none"
            autoCorrect={false}
            autoFocus
            className="rounded-lg border border-border-subtle px-3 py-2 text-foreground"
            value={code}
            onChangeText={setCode}
          />
          <Button
            label={gt`Finish`}
            size="compact"
            disabled={!code.trim()}
            onPress={() => void finish(phase.state)}
          />
        </>
      ) : (
        <Button
          label={gt`Sign in with OpenRouter`}
          tone="contrast"
          size="compact"
          leading={<ProviderIcon provider="openrouter" size={16} />}
          disabled={phase.kind === "starting"}
          onPress={() => void start()}
        />
      )}
      {error ? (
        <Text accessibilityRole="alert" className="text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {/* The key field below is the other way to set up OpenRouter. */}
      <View className="flex-row items-center gap-3">
        <View className="h-px flex-1 bg-border-subtle" />
        <Text textRole="footnote" className="text-foreground-muted">
          {gt`or paste an API key`}
        </Text>
        <View className="h-px flex-1 bg-border-subtle" />
      </View>
    </View>
  );
}
