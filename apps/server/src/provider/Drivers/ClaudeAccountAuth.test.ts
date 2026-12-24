import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";

import * as ClaudeAccountAuth from "./ClaudeAccountAuth.ts";

const signInUrl = "https://claude.ai/oauth/authorize?fixture";
const fixture = `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [command, operation, plan] = process.argv.slice(2);
if (command !== "auth" || operation !== "login" || plan !== "--claudeai") process.exit(1);
process.stdout.write("https://example.invalid/unrelated\\n");
process.stdout.write(${JSON.stringify(signInUrl)} + "\\nPaste code here if prompted > ");
const code = readFileSync(0, "utf8").trim();
if (code !== "fixture-code#state") process.exit(2);
writeFileSync(join(process.env.CLAUDE_CONFIG_DIR, "login"), "signed in");
`;

it.live("keeps the CLI sign-in and the pasted code scoped to the new Claude account", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const configDir = path.join(directory, "account");
    const instanceId = ProviderInstanceId.make("claude_work");
    const auth = yield* ClaudeAccountAuth.make({
      instanceId,
      configDir,
      enabled: true,
      binaryPath: writeFakeCli({ directory, name: "claude-fixture", source: fixture }),
      environment: { ...process.env, CLAUDE_CONFIG_DIR: path.join(directory, "local") },
      refresh: Effect.void,
    });

    const flow = yield* auth.start("owner");
    const waiting = yield* auth.subscribe("owner").pipe(
      Stream.filter((state) => state.phase === "waiting"),
      Stream.runHead,
    );
    expect(waiting).toMatchObject({
      _tag: "Some",
      value: {
        authorizationUrl: signInUrl,
        interaction: { id: "claude-code", type: "credentials", url: signInUrl },
      },
    });
    expect(yield* auth.subscribe("another client").pipe(Stream.runHead)).toMatchObject({
      _tag: "Some",
      value: { authorizationUrl: null, interaction: null },
    });

    yield* auth.respond!("owner", {
      instanceId,
      flowId: flow.flowId!,
      interactionId: "claude-code",
      response: { type: "credentials", values: { code: "fixture-code#state" } },
    });
    const settled = yield* auth.subscribe("owner").pipe(
      Stream.filter((state) => state.phase === "succeeded" || state.phase === "failed"),
      Stream.runHead,
    );
    expect(settled).toMatchObject({ _tag: "Some", value: { phase: "succeeded" } });
    expect(yield* fs.readFileString(path.join(configDir, "login"))).toBe("signed in");
    expect(yield* fs.exists(path.join(directory, "local"))).toBe(false);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);
