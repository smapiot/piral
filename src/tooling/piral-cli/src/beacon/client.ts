import { fork } from 'child_process';
import { EventEmitter } from 'events';
import { WebSocket } from 'ws';

import { log } from '../common/log';
import { isPortAvailable } from '../common/port';
import {
  beaconProtocol,
  beaconProtocolVersion,
  BeaconAcquireResult,
  BeaconCommand,
  BeaconEvent,
  BeaconMessage,
  BeaconPilet,
  BeaconPiletInput,
  BeaconPiralInput,
  BeaconPiralInstance,
  BeaconState,
} from './protocol';

const beaconHost = '127.0.0.1';

type DistributiveOmit<T, K extends keyof any> = T extends any ? Omit<T, K> : never;

type BeaconClientEvents = {
  [T in Exclude<BeaconMessage['type'], 'hello' | 'response'>]: BeaconEvent<T>;
} & {
  /**
   * The connection to the beacon has been lost - a reconnect is tried.
   */
  disconnected: {};
  /**
   * The connection to the (possibly new) beacon has been re-established.
   * All registrations with the previous beacon are gone.
   */
  reconnected: {};
  /**
   * The connection to the beacon could not be re-established.
   */
  gone: {};
};

export interface BeaconClient {
  /**
   * The port of the beacon.
   */
  readonly port: number;
  /**
   * Indicates if the beacon is still connected.
   */
  readonly connected: boolean;
  /**
   * Waits until the beacon is connected. Resolves with false if the
   * beacon could not be reached any more.
   */
  waitForConnection(): Promise<boolean>;
  addPiral(piral: BeaconPiralInput): Promise<BeaconPiralInstance>;
  updatePiral(piralId: string, piral: Partial<BeaconPiralInput>): Promise<BeaconPiralInstance>;
  removePiral(piralId: string): Promise<void>;
  findPiral(name: string): Promise<BeaconPiralInstance | undefined>;
  /**
   * Gets a debugged Piral instance with the given name, or the claim
   * to start one. Waits if another client holds the claim already.
   */
  acquirePiral(name: string): Promise<BeaconAcquireResult>;
  /**
   * Gives up the claim to start a Piral instance with the given name.
   */
  releasePiral(name: string): Promise<void>;
  installPilet(piralId: string, pilet: BeaconPiletInput): Promise<{ pilet: BeaconPilet; piral: BeaconPiralInstance }>;
  updatePilet(piletId: string, pilet: Partial<BeaconPiletInput>): Promise<BeaconPilet>;
  uninstallPilet(piletId: string): Promise<void>;
  list(): Promise<BeaconState>;
  subscribe(): Promise<BeaconState>;
  unsubscribe(): Promise<void>;
  on<T extends keyof BeaconClientEvents>(type: T, cb: (ev: BeaconClientEvents[T]) => void): void;
  off<T extends keyof BeaconClientEvents>(type: T, cb: (ev: BeaconClientEvents[T]) => void): void;
  close(): void;
}

function wait(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * Tries to connect to a beacon at the given port.
 * Resolves with the socket if a compatible beacon answered,
 * otherwise with undefined.
 */
function tryConnect(port: number, timeout = 2000) {
  return new Promise<WebSocket | undefined>((resolve) => {
    const socket = new WebSocket(`ws://${beaconHost}:${port}`);
    let done = false;

    const finish = (result: WebSocket | undefined) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        socket.removeAllListeners();

        if (!result) {
          socket.on('error', () => {});
          socket.terminate();
        }

        resolve(result);
      }
    };

    const onHello = (data: any) => {
      try {
        const message: BeaconMessage = JSON.parse(data.toString());

        if (message.type === 'hello' && message.protocol === beaconProtocol) {
          if (message.version === beaconProtocolVersion) {
            return finish(socket);
          }

          log(
            'generalDebug_0003',
            `The beacon at port ${port} uses protocol version ${message.version}, but ${beaconProtocolVersion} is required.`,
          );
        }
      } catch {
        // not a beacon
      }

      finish(undefined);
    };

    const timer = setTimeout(() => finish(undefined), timeout);
    socket.on('message', onHello);
    socket.on('error', (err) => {
      log('generalDebug_0003', `Could not connect to the beacon at port ${port}: ${err?.message}`);
      finish(undefined);
    });
    socket.on('close', () => finish(undefined));
  });
}

/**
 * Spawns a detached beacon process, which outlives the current process.
 */
function spawnBeacon(port: number) {
  return new Promise<boolean>((resolve) => {
    let child: ReturnType<typeof fork>;

    try {
      child = fork(require.resolve('../beacon-host'), [`${port}`], {
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        execArgv: [],
        // passed on to spawn - avoids a console window on Windows
        ...({ windowsHide: true } as {}),
      });
    } catch (err) {
      log('generalDebug_0003', `Could not spawn the beacon process: ${err}`);
      return resolve(false);
    }

    const finish = (success: boolean) => {
      clearTimeout(timer);
      child.removeAllListeners();

      if (child.connected) {
        child.disconnect();
      }

      child.unref();
      resolve(success);
    };

    const timer = setTimeout(() => finish(false), 10000);

    child.on('message', (msg: any) => {
      if (msg?.type === 'ready') {
        finish(true);
      } else if (msg?.type === 'error') {
        log('generalDebug_0003', `The beacon process failed to start: ${msg.message}`);
        finish(false);
      }
    });
    child.on('error', () => finish(false));
    child.on('exit', () => finish(false));
  });
}

function createClient(port: number, initialSocket: WebSocket): BeaconClient {
  const events = new EventEmitter();
  const pending = new Map<string, { resolve(data: any): void; reject(err: Error): void }>();
  let socket = initialSocket;
  let counter = 0;
  let state: 'connected' | 'reconnecting' | 'gone' | 'closed' = 'connected';

  events.setMaxListeners(0);

  const onMessage = (data: any) => {
    let message: BeaconMessage;

    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }

    if (message.type === 'response') {
      const request = pending.get(message.ref);

      if (request) {
        pending.delete(message.ref);

        if (message.ok === true) {
          request.resolve(message.data);
        } else {
          request.reject(new Error(message.error));
        }
      }
    } else if (message.type !== 'hello') {
      events.emit(message.type, message);
    }
  };

  const reconnect = async () => {
    // spread the attempts of the different processes a bit
    for (let attempt = 0; attempt < 5 && state === 'reconnecting'; attempt++) {
      await wait(100 * 2 ** attempt + Math.random() * 100);

      if (state !== 'reconnecting') {
        return;
      }

      const newSocket = await establishConnection(port);

      if (newSocket) {
        if (state !== 'reconnecting') {
          newSocket.close();
          return;
        }

        log('generalDebug_0003', `Reconnected to the beacon at port ${port}.`);
        bind(newSocket);
        state = 'connected';
        events.emit('reconnected', {});
        return;
      }
    }

    if (state === 'reconnecting') {
      log('generalDebug_0003', `Could not reconnect to the beacon at port ${port}.`);
      state = 'gone';
      events.emit('gone', {});
    }
  };

  const onClose = () => {
    if (state === 'connected') {
      for (const request of pending.values()) {
        request.reject(new Error('The connection to the beacon has been closed.'));
      }

      pending.clear();
      log('generalDebug_0003', `The connection to the beacon has been closed.`);
      state = 'reconnecting';
      events.emit('disconnected', {});
      reconnect();
    }
  };

  const onError = (err: Error) => {
    log('generalDebug_0003', `The connection to the beacon failed: ${err?.message}`);
  };

  const bind = (newSocket: WebSocket) => {
    socket = newSocket;
    socket.on('message', onMessage);
    socket.on('close', onClose);
    socket.on('error', onError);
  };

  bind(initialSocket);

  const request = <T = any>(command: DistributiveOmit<BeaconCommand, 'id'>) =>
    new Promise<T>((resolve, reject) => {
      if (state !== 'connected') {
        return reject(new Error('The beacon is not connected.'));
      }

      const id = `${++counter}`;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ ...command, id }));
    });

  return {
    port,
    get connected() {
      return state === 'connected';
    },
    waitForConnection() {
      if (state === 'connected') {
        return Promise.resolve(true);
      } else if (state !== 'reconnecting') {
        return Promise.resolve(false);
      }

      return new Promise<boolean>((resolve) => {
        const done = (result: boolean) => {
          events.off('reconnected', onReconnected);
          events.off('gone', onGone);
          resolve(result);
        };
        const onReconnected = () => done(true);
        const onGone = () => done(false);
        events.on('reconnected', onReconnected);
        events.on('gone', onGone);
      });
    },
    addPiral(piral) {
      return request({ type: 'add-piral', piral });
    },
    updatePiral(piralId, piral) {
      return request({ type: 'update-piral', piralId, piral });
    },
    removePiral(piralId) {
      return request({ type: 'remove-piral', piralId });
    },
    findPiral(name) {
      return request({ type: 'find-piral', name });
    },
    acquirePiral(name) {
      return request({ type: 'acquire-piral', name });
    },
    releasePiral(name) {
      return request({ type: 'release-piral', name });
    },
    installPilet(piralId, pilet) {
      return request({ type: 'install-pilet', piralId, pilet });
    },
    updatePilet(piletId, pilet) {
      return request({ type: 'update-pilet', piletId, pilet });
    },
    uninstallPilet(piletId) {
      return request({ type: 'uninstall-pilet', piletId });
    },
    list() {
      return request({ type: 'list' });
    },
    subscribe() {
      return request({ type: 'subscribe' });
    },
    unsubscribe() {
      return request({ type: 'unsubscribe' });
    },
    on(type, cb) {
      events.on(type, cb);
    },
    off(type, cb) {
      events.off(type, cb);
    },
    close() {
      if (state !== 'closed') {
        const previous = state;
        state = 'closed';
        socket.close();

        if (previous !== 'connected') {
          // someone may still wait for the connection
          events.emit('gone', {});
        }
      }
    },
  };
}

/**
 * Connects to the beacon at the given port - starting it if necessary.
 */
async function establishConnection(port: number) {
  let socket = await tryConnect(port);

  if (!socket) {
    if (!(await isPortAvailable(port, beaconHost))) {
      log('generalDebug_0003', `The port ${port} is occupied, but not by a beacon.`);
      return undefined;
    }

    log('generalDebug_0003', `No beacon found. Starting a new beacon at port ${port} ...`);
    await spawnBeacon(port);

    // even if we did not start the beacon successfully, another process may have been faster
    for (let i = 0; !socket && i < 5; i++) {
      socket = await tryConnect(port);

      if (!socket) {
        await wait(200);
      }
    }
  }

  return socket;
}

/**
 * Connects to the beacon running at the given port. If no beacon
 * is running yet and the port is free, a new beacon is started.
 * Resolves with undefined if the beacon cannot be used, e.g., if
 * the port is occupied by something else.
 */
export async function connectBeacon(port: number): Promise<BeaconClient | undefined> {
  log('generalDebug_0003', `Looking for the beacon at port ${port} ...`);
  const socket = await establishConnection(port);

  if (!socket) {
    log('generalDebug_0003', `Could not connect to the beacon at port ${port}. Continuing without beacon.`);
    return undefined;
  }

  log('generalDebug_0003', `Connected to the beacon at port ${port}.`);
  return createClient(port, socket);
}
