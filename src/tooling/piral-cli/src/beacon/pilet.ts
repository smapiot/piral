import { readFile } from 'fs/promises';
import { join } from 'path';
import { log } from '../common/log';
import type { BeaconClient } from './client';
import type { BeaconPiletInput, BeaconPiralInstance } from './protocol';
import type { Bundler } from '../types';

export interface DebuggedPilet {
  root: string;
  bundler: Bundler;
}

export interface PiletBeaconAttachment {
  /**
   * The Piral instance the pilets have been installed into.
   */
  piral: BeaconPiralInstance;
  /**
   * Uninstalls the pilets from the Piral instance.
   */
  detach(): Promise<void>;
}

async function getPiletResource(pilet: DebuggedPilet): Promise<BeaconPiletInput> {
  const { root, bundler } = pilet;
  const content = await readFile(join(root, 'package.json'), 'utf8');
  const { name, version } = JSON.parse(content);

  return {
    name,
    version,
    root,
    bundleDir: bundler.bundle.dir,
    bundleName: bundler.bundle.name,
    pid: process.pid,
  };
}

/**
 * Installs the given (debugged) pilets into a Piral instance that is debugged in
 * another process. Resolves with undefined if the pilets could not be installed,
 * e.g., because the Piral instance is gone in the meantime.
 * @param client The beacon client to use.
 * @param piral The Piral instance to install the pilets into.
 * @param pilets The pilets to install.
 * @param onLost Called when the Piral instance is gone after the pilets have been installed.
 */
export async function attachPilets(
  client: BeaconClient,
  piral: BeaconPiralInstance,
  pilets: Array<DebuggedPilet>,
  onLost: () => void,
): Promise<PiletBeaconAttachment | undefined> {
  const disposers: Array<() => void> = [];
  const ids: Array<string> = [];
  let installed = false;
  let attached = true;

  const cleanup = () => {
    attached = false;
    disposers.splice(0, disposers.length).forEach((dispose) => dispose());
  };

  const lost = () => {
    if (attached) {
      cleanup();

      // only report it if we were successful in the first place
      if (installed) {
        onLost();
      }
    }
  };

  const onPiralRemoved = (e: { piral: BeaconPiralInstance }) => {
    if (e.piral.id === piral.id) {
      log('generalDebug_0003', `The Piral instance "${piral.name}" has been removed from the beacon.`);
      lost();
    }
  };

  // listen before installing - the instance may go away at any time
  client.on('piral-removed', onPiralRemoved);
  client.on('disconnected', lost);

  disposers.push(() => {
    client.off('piral-removed', onPiralRemoved);
    client.off('disconnected', lost);
  });

  try {
    for (const pilet of pilets) {
      await pilet.bundler.ready();

      if (!attached) {
        break;
      }

      const resource = await getPiletResource(pilet);
      // fails if the Piral instance is gone in the meantime
      const result = await client.installPilet(piral.id, resource);
      const id = result.pilet.id;
      const handler = () => {
        if (attached) {
          getPiletResource(pilet)
            .then((res) => client.updatePilet(id, res))
            .catch((err) => log('generalDebug_0003', `Could not update the pilet at the beacon: ${err?.message}`));
        }
      };

      ids.push(id);
      pilet.bundler.on(handler);
      disposers.push(() => pilet.bundler.off(handler));
    }
  } catch (err) {
    log('generalDebug_0003', `Could not install the pilets at the beacon: ${err?.message}`);
    cleanup();
  }

  if (!attached) {
    // the instance is gone or failed - remove what has been installed so far
    await Promise.all(ids.map((id) => client.uninstallPilet(id).catch(() => {})));
    return undefined;
  }

  installed = true;

  return {
    piral,
    async detach() {
      if (attached) {
        cleanup();
        await Promise.all(ids.map((id) => client.uninstallPilet(id).catch(() => {})));
      }
    },
  };
}
