import { log, logInfo } from '../common/log';
import type { BeaconClient } from './client';
import type { BeaconPilet, BeaconPiralInput, BeaconPiralInstance, BeaconPiralKind } from './protocol';
import type { Bundler, BundleDetails } from '../types';

/**
 * Represents a pilet that is debugged in another process. It
 * behaves like a bundler that is always ready - the other process
 * tells us (via the beacon) when its bundle changed.
 */
class RemotePiletBundler implements Bundler {
  private readonly listeners: Array<(args: any) => void> = [];
  public bundle: BundleDetails;

  constructor(pilet: BeaconPilet) {
    this.update(pilet);
  }

  update(pilet: BeaconPilet) {
    this.bundle = {
      dir: pilet.bundleDir,
      name: pilet.bundleName,
      hash: '',
    };
  }

  start() {}

  stop() {
    return Promise.resolve();
  }

  ready() {
    return Promise.resolve();
  }

  on(cb: (args: any) => void) {
    this.listeners.push(cb);
  }

  off(cb: (args: any) => void) {
    const idx = this.listeners.indexOf(cb);
    idx >= 0 && this.listeners.splice(idx, 1);
  }

  emit() {
    const args = { ...this.bundle };
    this.listeners.forEach((cb) => cb(args));
  }
}

export interface RemotePilet {
  id: string;
  name: string;
  root: string;
  bundler: RemotePiletBundler;
}

export interface ServedPilet {
  root: string;
  bundler: Bundler;
}

export type HostUpdate = (options: { pilets: Array<ServedPilet> }) => void;

export interface BeaconHost {
  /**
   * The registered Piral instance, if any.
   */
  readonly piral: BeaconPiralInstance | undefined;
  /**
   * Gets the currently installed remote pilets.
   */
  readonly remotePilets: Array<RemotePilet>;
  /**
   * Sets the update function of the currently running debug server.
   * Called with the local pilets followed by the remote pilets.
   */
  connect(update: HostUpdate): void;
  /**
   * Sets the pilets that are debugged by this process (if any).
   */
  setLocalPilets(pilets: Array<ServedPilet>): void;
  /**
   * Registers or updates the Piral instance at the beacon.
   */
  announce(piral: Omit<BeaconPiralInput, 'kind'>): Promise<void>;
  /**
   * Removes the Piral instance from the beacon. The pilets of other
   * processes are informed and will look for another Piral instance.
   */
  withdraw(): Promise<void>;
  /**
   * Stops listening to the beacon.
   */
  dispose(): void;
}

/**
 * Makes a debugged Piral instance (either the app shell directly or an emulator
 * serving pilets) available to other debug processes via the beacon - pilets
 * debugged in other processes can then be installed into this instance.
 * @param client The beacon client to use.
 * @param kind The kind of debugging.
 * @param onSuperseded Called when the app shell is now directly debugged by another process.
 */
export function createBeaconHost(
  client: BeaconClient,
  kind: BeaconPiralKind,
  onSuperseded?: (by: BeaconPiralInstance) => void,
): BeaconHost {
  const remotePilets: Array<RemotePilet> = [];
  let localPilets: Array<ServedPilet> = [];
  let piral: BeaconPiralInstance = undefined;
  let lastInfo: Omit<BeaconPiralInput, 'kind'> = undefined;
  let update: HostUpdate = () => {};
  // events regarding our instance may arrive before the registration call returned
  let early: Array<{ piral: BeaconPiralInstance; by: BeaconPiralInstance }> = [];

  const publish = (changed: Array<RemotePilet> = []) => {
    // re-wire the injector with the current list, then let the changed pilets announce themselves
    update({ pilets: [...localPilets, ...remotePilets] });
    changed.forEach((p) => p.bundler.emit());
  };

  const onInstalled = ({ pilet }: { pilet: BeaconPilet }) => {
    if (pilet.piral === piral?.id && !remotePilets.some((p) => p.id === pilet.id)) {
      const remote: RemotePilet = {
        id: pilet.id,
        name: pilet.name,
        root: pilet.root,
        bundler: new RemotePiletBundler(pilet),
      };
      remotePilets.push(remote);
      logInfo(`Added pilet "${pilet.name}" debugged from "${pilet.root}".`);
      publish([remote]);
    }
  };

  const onUpdated = ({ pilet }: { pilet: BeaconPilet }) => {
    const remote = remotePilets.find((p) => p.id === pilet.id);

    if (remote) {
      log('generalDebug_0003', `Updating pilet "${pilet.name}" from the beacon.`);
      remote.bundler.update(pilet);
      remote.bundler.emit();
    }
  };

  const onUninstalled = ({ pilet }: { pilet: BeaconPilet }) => {
    const idx = remotePilets.findIndex((p) => p.id === pilet.id);

    if (idx !== -1) {
      remotePilets.splice(idx, 1);
      logInfo(`Removed pilet "${pilet.name}" debugged from "${pilet.root}".`);
      publish();
    }
  };

  const onSupersededEvent = (e: { piral: BeaconPiralInstance; by: BeaconPiralInstance }) => {
    if (!piral) {
      early.push(e);
    } else if (e.piral.id === piral.id) {
      onSuperseded?.(e.by);
    }
  };

  const onDisconnected = () => {
    // the beacon is gone - so are the pilets of the other processes
    piral = undefined;

    if (remotePilets.length > 0) {
      remotePilets.splice(0, remotePilets.length);
      publish();
    }
  };

  client.on('pilet-installed', onInstalled);
  client.on('pilet-updated', onUpdated);
  client.on('pilet-uninstalled', onUninstalled);
  client.on('piral-superseded', onSupersededEvent);
  // a directly debugged shell is always registered - emulators are coordinated by their processes
  const onReconnected = () => {
    if (kind === 'shell' && lastInfo) {
      host.announce(lastInfo);
    }
  };

  client.on('disconnected', onDisconnected);
  client.on('reconnected', onReconnected);

  const host: BeaconHost = {
    get piral() {
      return piral;
    },
    get remotePilets() {
      return remotePilets;
    },
    connect(newUpdate) {
      update = newUpdate;
      publish(remotePilets);
    },
    setLocalPilets(pilets) {
      localPilets = pilets;
      publish();
    },
    async announce(info) {
      lastInfo = info;

      try {
        if (piral) {
          piral = await client.updatePiral(piral.id, info);
        } else {
          piral = await client.addPiral({ ...info, kind });
          log('generalDebug_0003', `Registered the Piral instance "${info.name}" (${kind}) at the beacon.`);
          const missed = early.filter((e) => e.piral.id === piral.id);
          early = [];
          missed.forEach(onSupersededEvent);
        }
      } catch (err) {
        log('generalDebug_0003', `Could not register the Piral instance at the beacon: ${err?.message}`);
      }
    },
    async withdraw() {
      const current = piral;
      piral = undefined;
      lastInfo = undefined;

      if (remotePilets.length > 0) {
        remotePilets.splice(0, remotePilets.length);
        publish();
      }

      if (current && client.connected) {
        await client.removePiral(current.id).catch(() => {});
      }
    },
    dispose() {
      client.off('pilet-installed', onInstalled);
      client.off('pilet-updated', onUpdated);
      client.off('pilet-uninstalled', onUninstalled);
      client.off('piral-superseded', onSupersededEvent);
      client.off('disconnected', onDisconnected);
      client.off('reconnected', onReconnected);
    },
  };

  return host;
}
