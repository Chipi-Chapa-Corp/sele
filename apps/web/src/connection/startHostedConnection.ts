import "../browserPolyfills";
import "../i18n/initializeI18n";
import { isHostedStaticApp } from "../hostedPairing";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";

export function startHostedConnection(main: Promise<unknown>) {
  if (!isHostedStaticApp()) return;
  const release = appAtomRegistry.mount(environmentPresentations.presentationsAtom);
  // Main takes over during module evaluation. If it never loads, even idle session atoms
  // would keep the sockets open on the static error page.
  void main.then(release, () => appAtomRegistry.dispose());
}
