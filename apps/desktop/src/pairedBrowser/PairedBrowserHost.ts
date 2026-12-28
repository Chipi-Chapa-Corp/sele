// oxlint-disable effecttsgo/node-builtin-import -- Persist the encrypted pairing with an atomic rename.
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "node:crypto";
import { clipboard, shell } from "electron";
import type {
  PairedBrowserAction,
  PairedBrowserResult,
  PairedBrowserSettingsRequest,
  PairedBrowserSettingsState,
  PairedBrowser as Browser,
} from "@t3tools/contracts/pairedBrowser";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import {
  FIREFOX_ADDON_FILENAME,
  SHARED_EXTENSION_FILES,
  materializeFirefoxAddonXpi,
} from "./FirefoxAddonPackage.ts";
import { PairedBrowserConnection } from "./PairedBrowserConnection.ts";

class PairingSecretStoreUnavailable extends Schema.TaggedError<
  PairingSecretStoreUnavailable,
  { readonly brand: unique symbol }
>()("PairingSecretStoreUnavailable", { message: Schema.String }) {}

const decodePairing = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      port: Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: 65535 })),
      token: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/)),
    }),
  ),
);

export class PairedBrowserHost extends Context.Service<
  PairedBrowserHost,
  {
    readonly restore: Effect.Effect<void>;
    readonly settings: (
      input: PairedBrowserSettingsRequest,
    ) => Effect.Effect<PairedBrowserSettingsState>;
    readonly invoke: (
      browser: Browser,
      owner: string,
      action: PairedBrowserAction,
    ) => Promise<PairedBrowserResult>;
    readonly connectedBrowsers: () => ReadonlyArray<Browser>;
    readonly onChange: (listener: () => void) => () => void;
  }
>()("@t3tools/desktop/pairedBrowser/PairedBrowserHost") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const folder = environment.path.join(environment.stateDir, "paired-browsers");
  const extension = environment.isPackaged
    ? environment.path.join(environment.resourcesPath, "sele-browser-extension")
    : environment.path.join(
        environment.rootDir,
        "apps",
        "desktop",
        "resources",
        "sele-browser-extension",
      );

  const assertEncryption = Effect.gen(function* () {
    const backend = yield* safeStorage.selectedStorageBackend;
    if (!(yield* safeStorage.isEncryptionAvailable) || Option.contains(backend, "basic_text")) {
      return yield* new PairingSecretStoreUnavailable({
        message: "Browser pairing requires an OS secret store.",
      });
    }
  });

  const listeners = new Set<() => void>();
  let lastConnectedKey = "";
  const browserOrder: ReadonlyArray<Browser> = ["chrome", "opera", "firefox"];
  const connectedBrowsers = (): ReadonlyArray<Browser> =>
    browserOrder.filter((browser) => browsers[browser].connected);
  const notifyChange = () => {
    const key = connectedBrowsers().join(",");
    if (key === lastConnectedKey) return;
    lastConnectedKey = key;
    for (const listener of listeners) listener();
  };

  const createConnection = (browser: Browser, name: "Chrome" | "Opera" | "Firefox") => {
    const file = environment.path.join(folder, `${browser}.json`);
    return new PairedBrowserConnection(
      name,
      {
        async load() {
          let encrypted: Buffer;
          try {
            encrypted = await NodeFSP.readFile(file);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw new Error(`Unable to read the saved ${name} connection.`, { cause: error });
          }
          await runPromise(assertEncryption);
          try {
            const json = await runPromise(safeStorage.decryptString(encrypted));
            return decodePairing(json);
          } catch {
            throw new Error(
              `Unable to decrypt the saved ${name} connection. Pair it again in Settings.`,
            );
          }
        },
        async save(pairing) {
          await runPromise(assertEncryption);
          const encrypted = await runPromise(safeStorage.encryptString(JSON.stringify(pairing)));
          await NodeFSP.mkdir(folder, { recursive: true, mode: 0o700 });
          const temporary = `${file}.${NodeCrypto.randomUUID()}.tmp`;
          try {
            await NodeFSP.writeFile(temporary, encrypted, { mode: 0o600, flag: "wx" });
            await NodeFSP.rename(temporary, file);
          } finally {
            await NodeFSP.rm(temporary, { force: true });
          }
        },
        async clear() {
          await NodeFSP.rm(file, { force: true });
        },
      },
      notifyChange,
    );
  };

  const browsers = {
    chrome: createConnection("chrome", "Chrome"),
    opera: createConnection("opera", "Opera"),
    firefox: createConnection("firefox", "Firefox"),
  };
  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      Object.values(browsers),
      (browser) => Effect.promise(() => browser.close()).pipe(Effect.ignore),
      { concurrency: 3, discard: true },
    ),
  );
  return PairedBrowserHost.of({
    restore: Effect.forEach(
      Object.values(browsers),
      (browser) => Effect.promise(() => browser.restore()),
      { concurrency: 3, discard: true },
    ),
    settings: Effect.fn("PairedBrowserHost.settings")(function ({
      browser,
      action,
    }: PairedBrowserSettingsRequest) {
      const connection = browsers[browser];
      return Effect.tryPromise({
        try: async () => {
          switch (action) {
            case "status":
              break;
            case "pair":
              await connection.pair();
              break;
            case "disconnect":
              await connection.disconnect();
              break;
            case "copyAddress": {
              const address = connection.pairingAddress;
              if (!address) throw new Error("Generate a pairing address first.");
              await clipboard.writeText(address);
              break;
            }
            case "showExtension": {
              if (browser === "firefox") {
                const xpiPath = environment.path.join(folder, FIREFOX_ADDON_FILENAME);
                await materializeFirefoxAddonXpi(extension, xpiPath);
                shell.showItemInFolder(xpiPath);
                break;
              }
              const directory = environment.path.join(folder, "chromium-extension");
              await NodeFSP.mkdir(environment.path.join(directory, "icons"), {
                recursive: true,
                mode: 0o700,
              });
              for (const file of ["manifest.json", ...SHARED_EXTENSION_FILES]) {
                await NodeFSP.copyFile(
                  environment.path.join(extension, file),
                  environment.path.join(directory, file),
                );
              }
              const error = await shell.openPath(directory);
              if (error) throw new Error("Unable to open the bundled browser extension folder.");
              break;
            }
          }
          return connection.status;
        },
        catch: (error) => (error instanceof Error ? error.message : "Browser pairing failed."),
      }).pipe(Effect.catch((message) => Effect.succeed({ status: "error" as const, message })));
    }),
    invoke: (browser, owner, action) => browsers[browser].invoke(owner, action),
    connectedBrowsers,
    onChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  });
});

export const layer = Layer.effect(PairedBrowserHost, make);
