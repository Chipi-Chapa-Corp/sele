// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { packageFlatpakBundle } from "./package-flatpak-bundle.mjs";

const { spawnSync } = NodeChildProcess;
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const { access, copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } = NodeFSP;
const { tmpdir } = NodeOS;
const { dirname, join, resolve } = NodePath;
const { fileURLToPath } = NodeURL;

const APP_ID = "com.chipichapa.sele";
const REPO_URL = "https://chipi-chapa-corp.github.io/sele/flatpak";
const RUNTIME = "org.freedesktop.Platform";
const RUNTIME_VERSION = "25.08";
const SDK = "org.freedesktop.Sdk";
const BASE = "org.electronjs.Electron2.BaseApp";
const BASE_VERSION = "25.08";
const ARCH = "x86_64";
const BRANCH = "stable";
const FINISH_ARGS = [
  "--socket=wayland",
  "--socket=fallback-x11",
  "--socket=pulseaudio",
  "--share=ipc",
  "--device=dri",
  "--device=kvm",
  "--share=network",
  "--filesystem=host",
  "--filesystem=/tmp",
  "--socket=ssh-auth",
  "--talk-name=org.freedesktop.secrets",
  "--talk-name=org.kde.kwalletd5",
  "--talk-name=org.kde.kwalletd6",
  "--talk-name=org.freedesktop.Flatpak",
  "--unset-env=ELECTRON_RUN_AS_NODE",
];

let cachedImageMagick = null;

function resolveImageMagick() {
  if (cachedImageMagick !== null) return cachedImageMagick;
  for (const command of ["magick", "convert"]) {
    const result = spawnSync(command, ["-version"], { stdio: "ignore" });
    if (result.status === 0) {
      cachedImageMagick = command;
      return command;
    }
  }
  throw new Error("Neither magick nor convert is available for PNG resizing");
}

async function resizePng(sourcePng, targetPng, size) {
  const command = resolveImageMagick();
  await execFile(command, [sourcePng, "-resize", `${size}x${size}`, targetPng]);
}

function findInstalledBaseAppLocation() {
  for (const scope of [["--user"], ["--system"], []]) {
    const result = spawnSync(
      "flatpak",
      ["info", ...scope, "--show-location", `app/${BASE}/${ARCH}/${BASE_VERSION}`],
      { encoding: "utf8" },
    );
    if (result.status === 0) {
      const location = result.stdout.trim();
      if (location) return location;
    }
  }
  return null;
}

function hasHostAppStreamCompose() {
  const result = spawnSync("appstreamcli", ["compose", "--help"], { stdio: "ignore" });
  return result.status === 0;
}

export async function packageFlatpak({
  appDirectory = "release/linux-unpacked",
  bundlePath = "release/sele-linux-x64.flatpak",
  pagesRoot = "release/flatpak-pages",
  repositoryOnly = false,
} = {}) {
  await access(join(appDirectory, "sele"));
  await access(join(appDirectory, "resources/app.asar"));

  const desktopManifest = JSON.parse(await readFile("apps/desktop/package.json", "utf8"));
  const iconSource = resolve("assets/prod/black-universal-1024.png");
  const stage = await mkdtemp(join(tmpdir(), "sele-flatpak-"));
  const buildDirectory = join(stage, "build");
  const files = join(buildDirectory, "files");
  const repository = resolve(pagesRoot, "flatpak");

  const run = (command, args, label = args[0]) => {
    const started = performance.now();
    console.log(`Flatpak: ${label}`);
    const result = spawnSync(command, args, { stdio: "inherit" });
    if (result.status !== 0) throw result.error ?? new Error(`${command} ${label} failed`);
    console.log(
      `Flatpak: ${label} finished in ${((performance.now() - started) / 1000).toFixed(1)}s`,
    );
  };

  try {
    const baseAppLocation = findInstalledBaseAppLocation();
    if (baseAppLocation) {
      const started = performance.now();
      console.log("Flatpak: stage-baseapp");
      await mkdir(join(buildDirectory, "var"), { recursive: true });
      await cp(join(baseAppLocation, "files"), files, {
        recursive: true,
        verbatimSymlinks: true,
      });
      await writeFile(
        join(buildDirectory, "metadata"),
        `[Application]
name=${APP_ID}
runtime=${RUNTIME}/${ARCH}/${RUNTIME_VERSION}
sdk=${SDK}/${ARCH}/${RUNTIME_VERSION}
base=app/${BASE}/${ARCH}/${BASE_VERSION}
`,
      );
      console.log(
        `Flatpak: stage-baseapp finished in ${((performance.now() - started) / 1000).toFixed(1)}s`,
      );
    } else {
      run("flatpak", [
        "build-init",
        `--arch=${ARCH}`,
        `--base=${BASE}`,
        `--base-version=${BASE_VERSION}`,
        buildDirectory,
        APP_ID,
        SDK,
        RUNTIME,
        RUNTIME_VERSION,
      ]);
    }
    await mkdir(join(files, "bin"), { recursive: true });
    await mkdir(join(files, "share/applications"), { recursive: true });
    await writeFile(
      join(files, "bin/electron-wrapper"),
      `#!/bin/sh
unset ELECTRON_RUN_AS_NODE
export TMPDIR="$XDG_RUNTIME_DIR/app/$FLATPAK_ID"
if [ -n "\${WAYLAND_DISPLAY:-}" ]; then
  exec zypak-wrapper sele --ozone-platform=wayland "$@"
else
  exec zypak-wrapper sele "$@"
fi
`,
      { mode: 0o755 },
    );
    await writeFile(
      join(files, "share/applications", `${APP_ID}.desktop`),
      `[Desktop Entry]
Name=Sele
Comment=Desktop workspace for AI coding agents
Exec=electron-wrapper %U
Terminal=false
Type=Application
Icon=${APP_ID}
Categories=Development;
Keywords=AI;Codex;Claude;Cursor;OpenCode;Terminal;
MimeType=x-scheme-handler/t3;x-scheme-handler/t3code;x-scheme-handler/sele;
StartupWMClass=${APP_ID}
`,
    );
    await Promise.all(
      [16, 32, 48, 64, 128, 256, 512].map(async (size) => {
        const icons = join(files, "share/icons/hicolor", `${size}x${size}`, "apps");
        await mkdir(icons, { recursive: true });
        await resizePng(iconSource, join(icons, `${APP_ID}.png`), size);
      }),
    );
    await cp(resolve(appDirectory), join(files, "lib", APP_ID), {
      recursive: true,
      verbatimSymlinks: true,
    });
    await symlink(`/app/lib/${APP_ID}/sele`, join(files, "bin/sele"));
    for (const [source, destination] of [
      [
        "apps/desktop/resources/linux/com.chipichapa.sele.metainfo.xml",
        `share/metainfo/${APP_ID}.metainfo.xml`,
      ],
      ["LICENSE", `share/licenses/${APP_ID}/LICENSE`],
    ]) {
      const target = join(files, destination);
      await mkdir(dirname(target), { recursive: true });
      await cp(source, target, { recursive: true });
    }
    if (hasHostAppStreamCompose()) {
      run(
        "appstreamcli",
        [
          "compose",
          "--prefix=/",
          `--origin=${APP_ID}`,
          `--result-root=${files}`,
          `--data-dir=${join(files, "share/app-info/xmls")}`,
          `--icons-dir=${join(files, "share/app-info/icons/flatpak")}`,
          `--components=${APP_ID},${APP_ID}.desktop`,
          files,
        ],
        "appstreamcli-compose",
      );
    } else {
      run("flatpak", [
        "build",
        "--die-with-parent",
        buildDirectory,
        "appstreamcli",
        "compose",
        "--prefix=/",
        `--origin=${APP_ID}`,
        "--result-root=/app",
        "--data-dir=/app/share/app-info/xmls",
        "--icons-dir=/app/share/app-info/icons/flatpak",
        `--components=${APP_ID},${APP_ID}.desktop`,
        "/app",
      ]);
    }
    run("flatpak", ["build-finish", "--command=electron-wrapper", ...FINISH_ARGS, buildDirectory]);
    await mkdir(repository, { recursive: true });
    if (spawnSync("ostree", [`--repo=${repository}`, "init", "--mode=archive-z2"]).status === 0) {
      spawnSync("ostree", [`--repo=${repository}`, "config", "set", "core.zlib-level", "1"]);
    }
    run("flatpak", [
      "build-export",
      "--disable-fsync",
      "--no-update-summary",
      `--arch=${ARCH}`,
      repository,
      buildDirectory,
      BRANCH,
    ]);
    run("flatpak", [
      "build-update-repo",
      "--title=Sele",
      "--comment=Stable releases of Sele",
      "--description=Stable Flatpak releases of the Sele desktop workspace for AI coding agents",
      "--homepage=https://github.com/Chipi-Chapa-Corp/sele",
      `--icon=${REPO_URL}/sele.png`,
      `--default-branch=${BRANCH}`,
      "--generate-static-deltas",
      repository,
    ]);
    await Promise.all([
      copyFile(
        "apps/desktop/resources/linux/sele.flatpakrepo",
        join(repository, "sele.flatpakrepo"),
      ),
      copyFile("apps/desktop/resources/linux/sele.flatpakref", join(repository, "sele.flatpakref")),
      resizePng(iconSource, join(repository, "sele.png"), 512),
      copyFile(
        "apps/desktop/resources/linux/sele.flatpakrepo",
        resolve(bundlePath, "..", "sele.flatpakrepo"),
      ),
      copyFile(
        "apps/desktop/resources/linux/sele.flatpakref",
        resolve(bundlePath, "..", "sele.flatpakref"),
      ),
      writeFile(
        join(repository, "sele-build.json"),
        JSON.stringify({
          version: desktopManifest.version,
          appId: APP_ID,
          arch: ARCH,
          branch: BRANCH,
          repoUrl: REPO_URL,
        }),
      ),
      writeFile(join(pagesRoot, ".nojekyll"), ""),
    ]);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  if (!repositoryOnly) await packageFlatpakBundle({ repository, bundlePath });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const [appDirectory, bundlePath, pagesRoot] = args.filter((arg) => arg !== "--repository-only");
  await packageFlatpak({
    appDirectory,
    bundlePath,
    pagesRoot,
    repositoryOnly: args.includes("--repository-only"),
  });
}
