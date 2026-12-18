#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CI check; synchronous Node APIs keep it small.
// Fails when a committed GT catalog drifts from the source: `gt generate --check` would write a
// different en.json, or a locale catalog's keys differ from en.json. Needs no GT credentials or network.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const APPS = ["apps/web", "apps/mobile", "apps/desktop"];
const root = NodePath.resolve(import.meta.dirname, "..");
const gtCliExists = (cwd: string) =>
  Effect.runPromise(
    FileSystem.FileSystem.use((fs) =>
      fs.exists(NodePath.join(cwd, "node_modules/gt/bin/main.js")),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

const results = await Promise.all(
  APPS.map(async (app) => {
    const cwd = NodePath.join(root, app);
    if (!(await gtCliExists(cwd))) {
      return {
        app,
        ok: false,
        drifted: false,
        output: `${app}: GT CLI is missing. Install this app's dependencies before checking catalogs.`,
      };
    }
    try {
      await execFile(process.execPath, ["node_modules/gt/bin/main.js", "generate", "--check"], {
        cwd,
        encoding: "utf8",
      });
      return { app, ok: true, drifted: false, output: "" };
    } catch (error) {
      const execError = error as { stdout?: string; stderr?: string; message?: string };
      return {
        app,
        ok: false,
        drifted: true,
        output: `${app}: catalog check failed\n${execError.stdout ?? ""}${execError.stderr ?? execError.message ?? ""}`,
      };
    }
  }),
);

let failed = false;
let drifted = false;
for (const result of results) {
  if (!result.ok) {
    failed = true;
    if (result.drifted) drifted = true;
    console.error(result.output);
  }
}

if (failed) {
  if (drifted) {
    console.error(
      "\nIf catalogs drifted, run `vp run i18n:generate` in the app and translate any new keys.",
    );
  }
  process.exitCode = 1;
} else {
  console.log(`i18n catalogs match the source in ${APPS.join(", ")}.`);
}
