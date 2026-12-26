import "~/index.css";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceMutation,
} from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState, ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry as registry } from "../../rpc/atomRegistry";

const setup = vi.hoisted(() => ({
  mutate: vi.fn(
    async (_request: { input: { providerInstanceMutation: ProviderInstanceMutation } }) => ({
      _tag: "Success" as const,
    }),
  ),
  startAuth: vi.fn(),
  completeAuth: vi.fn(),
  openExternal: vi.fn(),
}));

const queries = vi.hoisted(() => ({
  providers: null as unknown,
  auth: null as unknown,
  install: null as unknown,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    providersIgnoringCheckedAtAtom: (() => queries.providers) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providersValueAtom: (() => queries.providers) as never,
      providerAuthState: (() => queries.auth) as never,
      providerInstallState: (() => queries.install) as never,
      mutateProviderInstance: setup.mutate as never,
      startProviderAuth: setup.startAuth as never,
      completeProviderAuth: setup.completeAuth as never,
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
  readPreparedConnection: (() => ({
    httpBaseUrl: "http://localhost:5000",
    target: { _tag: "DirectConnectionTarget" },
  })) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentHttpBaseUrl: () => "http://localhost:5000",
}));
vi.mock(import("../../localApi"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    ensureLocalApi: () => {
      const api = actual.ensureLocalApi();
      return { ...api, shell: { ...api.shell, openExternal: setup.openExternal } };
    },
  };
});

import { AddCodexAccountDialog } from "./AddCodexAccountDialog";
import { AddManagedCodexAccountDialog } from "./CodexSetupSection";

const environmentId = EnvironmentId.make("local");

function codexProvider(
  instanceId: ProviderInstanceId,
  auth: ServerProvider["auth"],
): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    installed: true,
    enabled: true,
    version: "test-version",
    status: "ready",
    auth,
    checkedAt: "2026-09-02T00:00:00.000Z",
    models: [],
    skills: [],
    slashCommands: [],
    setup: { canAuthenticate: true, canInstall: true },
  };
}

function setupProviders() {
  setup.mutate.mockClear();
  const providers = Atom.make<ReadonlyArray<ServerProvider> | null>([]).pipe(Atom.keepAlive);
  queries.providers = providers;
  return providers;
}

function createdInstanceId(): ProviderInstanceId {
  return setup.mutate.mock.calls[0]![0].input.providerInstanceMutation.instanceId;
}

function Owner({
  onClose,
  onAccountCreated,
}: {
  readonly onClose: () => void;
  readonly onAccountCreated: (instanceId: ProviderInstanceId) => void;
}) {
  const [shown, setShown] = useState(true);
  return shown ? (
    <AddCodexAccountDialog
      environmentId={environmentId}
      onClose={() => {
        onClose();
        setShown(false);
      }}
      onAccountCreated={onAccountCreated}
      renderSetup={() => <p>Sign in to ChatGPT</p>}
    />
  ) : null;
}

describe("AddCodexAccountDialog", () => {
  it("plays its close animation before the owner unmounts it once the account connects", async () => {
    const atom = setupProviders();
    const onClose = vi.fn();
    const onAccountCreated = vi.fn();
    // A long exit transition that the test finishes by hand, so the close is
    // observable mid-animation without waiting on real time.
    const style = document.createElement("style");
    style.textContent = `[data-slot="dialog-popup"] { transition: opacity 600s; }
      [data-slot="dialog-popup"][data-ending-style] { opacity: 0; }`;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <Owner onClose={onClose} onAccountCreated={onAccountCreated} />
      </AppAtomRegistryProvider>,
    );

    await userEvent.click(page.getByRole("button", { name: "Add provider" }));
    const instanceId = createdInstanceId();
    await act(() => registry.set(atom, [codexProvider(instanceId, { status: "unauthenticated" })]));
    // Telling the owner about the account does not skip the dialog's own sign-in.
    await expect.element(page.getByText("Sign in to ChatGPT")).toBeVisible();

    await act(() =>
      registry.set(atom, [
        codexProvider(instanceId, { status: "authenticated", subscriptionSharing: true }),
      ]),
    );
    // Closing the dialog starts its exit animation; unmounting now would cut it off.
    await vi.waitFor(() => expect(document.getAnimations()).not.toHaveLength(0));
    expect(onClose).not.toHaveBeenCalled();

    await act(() => {
      for (const animation of document.getAnimations()) animation.finish();
    });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    // onClose runs before the owner's unmount commits, so wait for the dialog to leave the DOM.
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });

  it("offers a copyable sign-in link and paste-back completion for a new local account", async () => {
    const providers = setupProviders();
    setup.startAuth.mockReset();
    setup.completeAuth.mockReset().mockResolvedValue({ _tag: "Success" });
    setup.openExternal.mockReset().mockResolvedValue(undefined);
    const auth = Atom.make<AsyncResult.AsyncResult<ProviderAuthState>>(AsyncResult.initial()).pipe(
      Atom.keepAlive,
    );
    queries.auth = auth;
    queries.install = Atom.make(
      AsyncResult.success<ProviderInstallState>({
        driver: ProviderDriverKind.make("codex"),
        operationId: null,
        phase: "idle",
        version: "1.0.0",
        installedVersion: "1.0.0",
        downloadedBytes: 0,
        totalBytes: null,
        canRemove: true,
        message: null,
      }),
    );
    const authorizationUrl = "https://example.test/authorize";
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <AddManagedCodexAccountDialog environmentId={environmentId} onClose={vi.fn()} />
      </AppAtomRegistryProvider>,
    );
    using clipboard = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);

    await userEvent.click(page.getByRole("button", { name: "Add provider" }));
    const instanceId = createdInstanceId();
    const flow = {
      instanceId,
      phase: "waiting",
      flowId: "flow-1",
      authorizationUrl,
      expiresAt: null,
      message: null,
    } as const;
    setup.startAuth.mockResolvedValue({ _tag: "Success", value: flow });
    await act(() =>
      registry.set(providers, [codexProvider(instanceId, { status: "unauthenticated" })]),
    );
    await vi.waitFor(() =>
      expect(setup.startAuth).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({ instanceId, callbackMode: "client" }),
        }),
      ),
    );
    await act(() => registry.set(auth, AsyncResult.success(flow)));

    await userEvent.click(page.getByRole("button", { name: "Copy sign-in link" }));
    expect(clipboard).toHaveBeenCalledWith(authorizationUrl);
    expect(setup.openExternal).not.toHaveBeenCalled();

    const callbackUrl = "http://127.0.0.1:50000/auth/callback?code=example&state=state-1";
    await userEvent.fill(page.getByLabelText("ChatGPT sign-in redirect URL"), callbackUrl);
    await userEvent.click(page.getByRole("button", { name: "Connect", exact: true }));
    expect(setup.completeAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, flowId: flow.flowId, callbackUrl },
    });
  });
});
