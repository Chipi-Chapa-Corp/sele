#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CI check; synchronous Node APIs keep it small.
// Fails when a committed GT catalog drifts from the source: `gt generate --check` would write a
// different en.json, or a locale catalog's keys differ from en.json. Needs no GT credentials or network.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const APPS = ["apps/web", "apps/mobile", "apps/desktop"];
const root = NodePath.resolve(import.meta.dirname, "..");

const results = await Promise.all(
  APPS.map(async (app) => {
    try {
      await execFile(process.execPath, ["node_modules/gt/bin/main.js", "generate", "--check"], {
        cwd: NodePath.join(root, app),
        encoding: "utf8",
      });
      return { app, ok: true, output: "" };
    } catch (error) {
      const execError = error as { stdout?: string; stderr?: string; message?: string };
      return {
        app,
        ok: false,
        output: `${execError.stdout ?? ""}${execError.stderr ?? execError.message ?? ""}`,
      };
    }
  }),
);

let failed = false;
for (const result of results) {
  if (!result.ok) {
    failed = true;
    console.error(`${result.app}: catalogs are out of date\n${result.output}`);
  }
}

if (failed) {
  console.error(
    "\nRun `vp run i18n:generate` in the app, then translate any new keys in every locale catalog.",
  );
  process.exitCode = 1;
} else {
  console.log(`i18n catalogs match the source in ${APPS.join(", ")}.`);
}
