// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const { spawnSync } = NodeChildProcess;
const { access, readFile } = NodeFSP;
const { dirname, join, resolve } = NodePath;
const { fileURLToPath } = NodeURL;

const RUNTIME_REPO_URL = "https://dl.flathub.org/repo/flathub.flatpakrepo";
const FAST_BUNDLE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "build-flatpak-bundle.py");

function supportsParallelBundleBuilder() {
  const probe = spawnSync(
    "python3",
    ["-c", 'import gi; gi.require_version("OSTree", "1.0"); from gi.repository import OSTree'],
    { stdio: "ignore" },
  );
  return probe.status === 0;
}

export async function packageFlatpakBundle({
  repository = "release/flatpak-pages/flatpak",
  bundlePath = "release/sele-linux-x64.flatpak",
} = {}) {
  await access(join(repository, "summary"));
  const metadata = JSON.parse(await readFile(join(repository, "sele-build.json"), "utf8"));
  const { appId, arch, branch, repoUrl } = metadata;
  const manifest = JSON.parse(await readFile("apps/desktop/package.json", "utf8"));
  if (metadata.version !== manifest.version) {
    throw new Error("Exported Flatpak repository does not match the validated source version");
  }
  if (supportsParallelBundleBuilder()) {
    const result = spawnSync(
      "python3",
      [
        FAST_BUNDLE_SCRIPT,
        "--repo",
        resolve(repository),
        "--output",
        resolve(bundlePath),
        "--app-id",
        appId,
        "--arch",
        arch,
        "--branch",
        branch,
        "--repo-url",
        repoUrl,
        "--runtime-repo",
        RUNTIME_REPO_URL,
      ],
      { stdio: "inherit" },
    );
    if (result.status !== 0) throw result.error ?? new Error("Flatpak bundle creation failed");
    return;
  }
  const started = performance.now();
  const result = spawnSync(
    "flatpak",
    [
      "build-bundle",
      `--arch=${arch}`,
      `--repo-url=${repoUrl}`,
      `--runtime-repo=${RUNTIME_REPO_URL}`,
      resolve(repository),
      resolve(bundlePath),
      appId,
      branch,
    ],
    { stdio: "inherit" },
  );
  if (result.status !== 0) throw result.error ?? new Error("Flatpak bundle creation failed");
  console.log(
    `Standalone Flatpak bundle finished in ${((performance.now() - started) / 1000).toFixed(1)}s`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [repository, bundlePath] = process.argv.slice(2);
  await packageFlatpakBundle({ repository, bundlePath });
}
