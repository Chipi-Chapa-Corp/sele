import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";

/** Where No project threads keep their folders, whether or not this T3 home allows them. */
export const scratchFolderRoot = (baseDir: string, path: Path.Path) =>
  path.resolve(baseDir, "scratch");

export const isScratchWorkspaceRoot = Effect.fn("ManagedProjectFolders.isScratchWorkspaceRoot")(
  function* (workspaceRoot: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const scratchRoot = scratchFolderRoot(serverConfig.baseDir, path);
    const resolved = path.resolve(workspaceRoot);
    if (resolved === scratchRoot) return true;
    const [realWorkspace, realScratch] = yield* Effect.all([
      fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved)),
      fileSystem.realPath(scratchRoot).pipe(Effect.orElseSucceed(() => scratchRoot)),
    ]);
    return realWorkspace === realScratch;
  },
);
