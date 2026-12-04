// @effect-diagnostics nodeBuiltinImport:off - CLI script to build, lint, or sign the Firefox .xpi add-on.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  FIREFOX_ADDON_FILENAME,
  FIREFOX_EXTENSION_ENTRIES,
  packFirefoxAddonBuffer,
} from "../apps/desktop/src/pairedBrowser/FirefoxAddonPackage.ts";

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const extensionRoot = NodePath.join(repoRoot, "apps/desktop/resources/sele-browser-extension");
const bundledXpiPath = NodePath.join(extensionRoot, "firefox", FIREFOX_ADDON_FILENAME);
const defaultOutputPath = NodePath.join(repoRoot, "release", FIREFOX_ADDON_FILENAME);

async function stageFirefoxAddon(stageDir) {
  for (const { source, archivePath } of FIREFOX_EXTENSION_ENTRIES) {
    const dest = NodePath.join(stageDir, archivePath);
    await NodeFSP.mkdir(NodePath.dirname(dest), { recursive: true });
    await NodeFSP.copyFile(NodePath.join(extensionRoot, source), dest);
  }
}

function runWebExt(args) {
  const result = NodeChildProcess.spawnSync("pnpm", ["dlx", "web-ext", ...args], {
    cwd: repoRoot,
    stdio: "inherit",
    env: process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`web-ext ${args[0] ?? ""} exited with status ${result.status}`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const sign = args.includes("--sign");
  const lint = args.includes("--lint");
  const bundle = args.includes("--bundle");
  const outFlagIndex = args.indexOf("--out");
  const outPath =
    outFlagIndex !== -1 && args[outFlagIndex + 1]
      ? NodePath.resolve(args[outFlagIndex + 1])
      : bundle
        ? bundledXpiPath
        : defaultOutputPath;

  if (lint || sign) {
    const stage = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "sele-firefox-addon-"));
    const sourceDir = NodePath.join(stage, "src");
    const artifactsDir = NodePath.join(stage, "artifacts");
    try {
      await stageFirefoxAddon(sourceDir);
      if (lint) {
        runWebExt(["lint", "--source-dir", sourceDir]);
      }
      if (sign) {
        const issuer = process.env.AMO_JWT_ISSUER?.trim();
        const secret = process.env.AMO_JWT_SECRET?.trim();
        if (!issuer || !secret) {
          throw new Error(
            "Signing requires AMO_JWT_ISSUER and AMO_JWT_SECRET environment variables (from https://addons.mozilla.org/developers/addon/api/key/).",
          );
        }
        await NodeFSP.mkdir(artifactsDir, { recursive: true });
        runWebExt([
          "sign",
          "--channel=unlisted",
          "--source-dir",
          sourceDir,
          "--artifacts-dir",
          artifactsDir,
          "--api-key",
          issuer,
          "--api-secret",
          secret,
        ]);
        const artifacts = (await NodeFSP.readdir(artifactsDir)).filter((name) =>
          name.endsWith(".xpi"),
        );
        if (artifacts.length !== 1) {
          throw new Error(`Expected one signed .xpi artifact, found: ${artifacts.join(", ")}`);
        }
        await NodeFSP.mkdir(NodePath.dirname(outPath), { recursive: true });
        await NodeFSP.copyFile(NodePath.join(artifactsDir, artifacts[0]), outPath);
        process.stdout.write(`Signed Firefox add-on written to ${outPath}\n`);
        return;
      }
    } finally {
      await NodeFSP.rm(stage, { recursive: true, force: true });
    }
  }

  const buffer = await packFirefoxAddonBuffer(extensionRoot);
  await NodeFSP.mkdir(NodePath.dirname(outPath), { recursive: true });
  await NodeFSP.writeFile(outPath, buffer);
  process.stdout.write(`Firefox add-on (.xpi) written to ${outPath} (${buffer.length} bytes)\n`);
}

await main();
