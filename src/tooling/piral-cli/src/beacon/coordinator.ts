import { config } from '../common/config';
import { log, logInfo, logWarn } from '../common/log';
import { openBrowserAt } from '../common/browser';
import { createBeaconHost } from './host';
import { attachPilets, DebuggedPilet } from './pilet';
import type { BeaconClient } from './client';
import type { BeaconAcquireResult, BeaconPiralInstance } from './protocol';

export interface PiletServer {
  port: number;
  https: boolean;
  update(pilets: Array<DebuggedPilet>): void;
  stop(): Promise<void>;
}

export interface PiletCoordinatorOptions {
  /**
   * The beacon client to use.
   */
  client: BeaconClient;
  /**
   * The name of the Piral instance.
   */
  app: string;
  /**
   * The version of the Piral instance.
   */
  appVersion?: string;
  /**
   * The public URL of the Piral instance.
   */
  publicUrl: string;
  /**
   * Opens the browser once the pilets are available.
   */
  open: boolean;
  /**
   * Gets the pilets currently debugged by this process.
   */
  getPilets(): Array<DebuggedPilet>;
  /**
   * Starts a debug server serving the Piral instance (emulator) with the given pilets.
   * @param open Opens the browser once the server is online.
   * @param pilets The pilets to serve.
   */
  startServer(open: boolean, pilets: Array<DebuggedPilet>): Promise<PiletServer>;
  /**
   * The time in ms to wait after reconnecting to a (new) beacon before looking
   * for the Piral instance - gives the previous hosts the chance to register again.
   */
  reconnectGracePeriod?: number;
}

export interface PiletCoordinator {
  /**
   * Resolves once the pilets are served for the first time - either
   * integrated in another debug process or by an own server.
   */
  started: Promise<void>;
  /**
   * Notifies that the pilets (i.e., their bundlers) changed.
   */
  refresh(): void;
  /**
   * Stops serving the pilets.
   */
  end(): Promise<void>;
}

type Signal = 'refresh' | 'lost' | 'superseded' | 'disconnected' | 'end';

/**
 * What to do after a phase finished:
 * - acquire: look for the Piral instance (or start one) again
 * - reconnect: the beacon is gone, wait for it to come back
 * - done: nothing more to do
 */
type Next = 'acquire' | 'reconnect' | 'done';

function wait(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * Coordinates serving the debugged pilets via the beacon for a single Piral instance:
 * - if the Piral instance is already debugged (directly or as emulator), the pilets are integrated there
 * - otherwise, this process serves the Piral instance as emulator and makes it available to other processes
 * - if the used Piral instance goes away, another Piral instance is used (or started)
 * - if the Piral instance is debugged directly while this process serves an emulator, the pilets move there
 * - if the beacon goes away, a new beacon is used - only if that fails, the pilets are served by an own server
 */
export function coordinatePilets(options: PiletCoordinatorOptions): PiletCoordinator {
  const { client, app, appVersion, publicUrl, getPilets, startServer, reconnectGracePeriod = 500 } = options;
  const signals: Array<Signal> = [];
  let wake: () => void = () => {};
  let notifyStarted: () => void = () => {};
  let notifyEnded: () => void = () => {};
  let shouldOpen = options.open;
  let ended = false;

  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });

  const endSignal = new Promise<undefined>((resolve) => {
    notifyEnded = () => resolve(undefined);
  });

  const signal = (reason: Signal) => {
    signals.push(reason);
    wake();
  };

  const nextSignal = async (): Promise<Signal> => {
    while (signals.length === 0) {
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }

    return signals.shift();
  };

  // only signals arriving after a state change are relevant for the new state
  const resetSignals = () => {
    signals.splice(0, signals.length);

    if (ended) {
      signals.push('end');
    }
  };

  const untilEnd = <T>(promise: Promise<T>) => Promise.race([promise, endSignal]);

  const consumeOpen = () => {
    const result = shouldOpen;
    shouldOpen = false;
    return result;
  };

  const onDisconnected = () => signal('disconnected');

  /**
   * Serves the pilets on an own server until the end.
   */
  const serveUntilEnd = async (server: PiletServer) => {
    while ((await nextSignal()) !== 'end') {
      server.update(getPilets());
    }

    await server.stop();
  };

  /**
   * Serves the pilets with the Piral instance as emulator for all debug processes.
   */
  const runHost = async (): Promise<Next> => {
    resetSignals();
    const host = createBeaconHost(client, 'emulator', (by) => {
      logInfo(`The Piral instance "${app}" is now debugged directly at ${by.url}. Moving the pilets there ...`);
      signal('superseded');
    });
    let server: PiletServer;

    try {
      server = await startServer(consumeOpen(), getPilets());
    } catch (err) {
      host.dispose();
      await client.releasePiral(app).catch(() => {});
      throw err;
    }

    const info = {
      name: app,
      version: appVersion,
      root: process.cwd(),
      port: server.port,
      publicUrl,
      url: `${server.https ? 'https' : 'http'}://${config.host}:${server.port}${publicUrl}`,
      pid: process.pid,
    };

    host.setLocalPilets(getPilets());
    host.connect(({ pilets }) => server.update(pilets as Array<DebuggedPilet>));
    await host.announce(info);
    notifyStarted();

    while (true) {
      const reason = await nextSignal();

      if (reason === 'refresh') {
        host.setLocalPilets(getPilets());
      } else if (reason === 'disconnected') {
        // keep serving while the beacon is gone; afterwards we try to be the host again
        log('generalDebug_0003', `Lost the beacon - continuing to serve the pilets.`);
        const reconnected = await untilEnd(client.waitForConnection());

        if (ended) {
          host.dispose();
          await server.stop();
          return 'done';
        } else if (!reconnected) {
          host.dispose();
          await serveUntilEnd(server);
          return 'done';
        }

        const result = await client.acquirePiral(app).catch((): BeaconAcquireResult => undefined);

        if (result?.claim) {
          await host.announce(info);
          host.setLocalPilets(getPilets());
        } else {
          // another process serves the Piral instance by now - we join it
          host.dispose();
          await server.stop();
          return result ? 'acquire' : 'reconnect';
        }
      } else {
        // superseded or end - other processes need to look for another Piral instance
        await host.withdraw();
        host.dispose();
        await server.stop();
        return reason === 'end' ? 'done' : 'acquire';
      }
    }
  };

  /**
   * Integrates the pilets into a Piral instance debugged by another process.
   */
  const runAttached = async (piral: BeaconPiralInstance): Promise<Next> => {
    resetSignals();
    const attaching = attachPilets(client, piral, getPilets(), () => signal('lost'));
    const attachment = await untilEnd(attaching);

    if (ended) {
      // ended while attaching - make sure to clean up
      attaching.then((a) => a?.detach());
      return 'done';
    } else if (!attachment) {
      // the Piral instance is gone in the meantime - try again
      await wait(100);
      return client.connected ? 'acquire' : 'reconnect';
    }

    logInfo(`Integrated the pilet(s) into the debugged Piral instance "${app}" running at ${piral.url}.`);
    notifyStarted();

    if (consumeOpen()) {
      openBrowserAt(piral.url);
    }

    let reason = await nextSignal();

    // the beacon going away results in the instance being lost, too
    while (reason === 'lost' && signals.includes('disconnected')) {
      reason = await nextSignal();
    }

    if (reason === 'disconnected') {
      return 'reconnect';
    } else if (reason === 'lost') {
      logWarn(`The debugged Piral instance "${app}" is gone. Looking for another one ...`);
      return client.connected ? 'acquire' : 'reconnect';
    }

    await attachment.detach();
    return reason === 'end' ? 'done' : 'acquire';
  };

  const run = async () => {
    client.on('disconnected', onDisconnected);

    try {
      let next: Next = client.connected ? 'acquire' : 'reconnect';

      while (!ended && next !== 'done') {
        if (next === 'reconnect') {
          const reconnected = await untilEnd(client.waitForConnection());

          if (ended) {
            return;
          } else if (!reconnected) {
            // the beacon cannot be used any more - serve the pilets on our own
            resetSignals();
            const server = await startServer(consumeOpen(), getPilets());
            notifyStarted();
            return await serveUntilEnd(server);
          }

          // processes that served the Piral instance before should get it back
          await untilEnd(wait(reconnectGracePeriod));
          next = 'acquire';
          continue;
        }

        const acquiring = client.acquirePiral(app).catch((): BeaconAcquireResult => undefined);
        const result = await untilEnd(acquiring);

        if (ended) {
          // in case we got the claim in the meantime we need to give it back
          acquiring.then((r) => r?.claim && client.releasePiral(app).catch(() => {}));
          return;
        } else if (!result) {
          next = 'reconnect';
        } else if (result.piral) {
          next = await runAttached(result.piral);
        } else {
          next = await runHost();
        }
      }
    } finally {
      client.off('disconnected', onDisconnected);
    }
  };

  const done = run();

  return {
    started: Promise.race([started, done.then(() => {})]),
    refresh() {
      signal('refresh');
    },
    async end() {
      ended = true;
      notifyEnded();
      signal('end');
      await done.catch(() => {});
    },
  };
}
