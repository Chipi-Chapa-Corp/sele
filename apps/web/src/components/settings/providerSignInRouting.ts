import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isLoopbackHost } from "@t3tools/shared/preview";

/**
 * Whether the server runs on this client's machine. An SSH tunnel also gives a loopback URL, but
 * only for the forwarded API port, so the provider's callback port on the remote stays unreachable.
 */
export const isLocalConnection = (connection: PreparedConnection | null) =>
  connection !== null &&
  connection.target._tag !== "SshConnectionTarget" &&
  isLoopbackHost(new URL(connection.httpBaseUrl).hostname);

/**
 * Always use headless client-side sign-in (copyable link + code/device-code/paste), so sign-in
 * works identically from any browser or device without relying on localhost redirects.
 */
export function readProviderAuthCallbackMode(_environmentId: EnvironmentId): "server" | "client" {
  return "client";
}

export const prefersClientCallback = (_local: boolean) => true;

export function readChatGptSignInRouting(_environmentId: EnvironmentId) {
  return {
    clientCallback: true,
    remoteWeb: true,
    primaryAuthEnvironmentId: null as EnvironmentId | null,
  };
}
