import { IncomingMessage } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import {
  beaconProtocol,
  beaconProtocolVersion,
  BeaconAcquireResult,
  BeaconCommand,
  BeaconMessage,
  BeaconPilet,
  BeaconPiralInstance,
  BeaconState,
} from './protocol';

export interface BeaconServerOptions {
  /**
   * The port to listen on.
   */
  port: number;
  /**
   * The host to bind to. Defaults to the loopback interface.
   */
  host?: string;
  /**
   * The time in ms to wait after the last client disconnected
   * before shutting down.
   */
  idleTimeout?: number;
  /**
   * The time in ms to wait for the first client to connect
   * before shutting down.
   */
  startupTimeout?: number;
}

export interface BeaconServer {
  /**
   * Resolves once the server has been shut down.
   */
  closed: Promise<void>;
  /**
   * Gets the current state of the beacon.
   */
  getState(): BeaconState;
  /**
   * Shuts the beacon down.
   */
  close(): Promise<void>;
}

interface Connection {
  socket: WebSocket;
  subscribed: boolean;
}

interface Waiter {
  connection: Connection;
  ref: string;
}

/**
 * A claim to start a Piral instance (emulator) with a given name.
 * Only one client can hold it - the others wait until the instance
 * has been registered.
 */
interface Reservation {
  owner: Connection;
  waiters: Array<Waiter>;
}

/**
 * Marks a command whose response is sent later.
 */
const deferred = Symbol('deferred');

/**
 * Starts the beacon server. The beacon manages the debugged
 * Piral instances and the pilets that are installed into them.
 * It shuts down automatically when no debug process is connected
 * any more.
 */
export function startBeaconServer(options: BeaconServerOptions): Promise<BeaconServer> {
  const { port, host = '127.0.0.1', idleTimeout = 3000, startupTimeout = 15000 } = options;
  const connections = new Set<Connection>();
  const pirals = new Map<string, { piral: BeaconPiralInstance; owner: Connection }>();
  const pilets = new Map<string, { pilet: BeaconPilet; owner: Connection }>();
  const reservations = new Map<string, Reservation>();
  let counter = 0;
  let shutdownTimer: NodeJS.Timeout = undefined;
  let notifyClosed = () => {};

  const closed = new Promise<void>((resolve) => {
    notifyClosed = resolve;
  });

  const nextId = (prefix: string) => `${prefix}-${process.pid}-${++counter}`;

  const getState = (): BeaconState => ({
    pirals: [...pirals.values()].map((m) => m.piral),
    pilets: [...pilets.values()].map((m) => m.pilet),
  });

  const isOpen = (connection: Connection) => connection.socket.readyState === WebSocket.OPEN;

  const send = (connection: Connection, message: BeaconMessage) => {
    if (isOpen(connection)) {
      connection.socket.send(JSON.stringify(message));
    }
  };

  const respond = (connection: Connection, ref: string, data: any) => {
    send(connection, { type: 'response', ref, ok: true, data });
  };

  const broadcastChange = () => {
    const state = getState();

    for (const connection of connections) {
      if (connection.subscribed) {
        send(connection, { type: 'changed', ...state });
      }
    }
  };

  /**
   * Finds the best Piral instance with the given name - a directly debugged
   * shell is preferred over an emulator.
   */
  const findPiral = (name: string, except?: Connection) => {
    let result: BeaconPiralInstance = undefined;

    for (const { piral, owner } of pirals.values()) {
      if (piral.name === name && owner !== except) {
        if (piral.kind === 'shell') {
          return piral;
        }

        result ??= piral;
      }
    }

    return result;
  };

  const removePilet = (id: string) => {
    const entry = pilets.get(id);

    if (entry) {
      pilets.delete(id);
      const host = pirals.get(entry.pilet.piral);

      if (host) {
        send(host.owner, { type: 'pilet-uninstalled', pilet: entry.pilet });
      }
    }
  };

  const removePiral = (id: string) => {
    const entry = pirals.get(id);

    if (entry) {
      pirals.delete(id);

      // the pilets are gone with the Piral instance; their owners need to know
      const owners = new Set<Connection>();

      for (const [piletId, { pilet, owner }] of pilets) {
        if (pilet.piral === id) {
          pilets.delete(piletId);
          owners.add(owner);
        }
      }

      for (const owner of owners) {
        send(owner, { type: 'piral-removed', piral: entry.piral });
      }
    }
  };

  /**
   * Resolves the waiting clients once a Piral instance with the name is available.
   */
  const resolveReservation = (name: string) => {
    const reservation = reservations.get(name);

    if (reservation) {
      reservations.delete(name);

      for (const { connection, ref } of reservation.waiters) {
        const piral = findPiral(name, connection);

        if (piral) {
          respond(connection, ref, { piral } as BeaconAcquireResult);
        } else {
          // only possible if the waiter registered the instance itself - let it try again
          acquire(connection, ref, name);
        }
      }
    }
  };

  /**
   * Hands the claim of a reservation over to the next waiting client.
   */
  const passReservation = (name: string) => {
    const reservation = reservations.get(name);

    if (reservation) {
      reservations.delete(name);
      const [next, ...rest] = reservation.waiters.filter((m) => isOpen(m.connection));

      if (next) {
        reservations.set(name, { owner: next.connection, waiters: rest });
        respond(next.connection, next.ref, { claim: true } as BeaconAcquireResult);
      }
    }
  };

  const acquire = (connection: Connection, ref: string, name: string) => {
    const piral = findPiral(name, connection);

    if (piral) {
      respond(connection, ref, { piral } as BeaconAcquireResult);
      return;
    }

    const reservation = reservations.get(name);

    if (!reservation) {
      reservations.set(name, { owner: connection, waiters: [] });
      respond(connection, ref, { claim: true } as BeaconAcquireResult);
    } else if (reservation.owner === connection) {
      respond(connection, ref, { claim: true } as BeaconAcquireResult);
    } else {
      reservation.waiters.push({ connection, ref });
    }
  };

  const addPiral = (connection: Connection, piral: BeaconPiralInstance) => {
    pirals.set(piral.id, { piral, owner: connection });

    if (piral.kind === 'shell') {
      // the app shell is now debugged directly - the emulators for it should step aside
      for (const { piral: other, owner } of pirals.values()) {
        if (other.name === piral.name && other.kind === 'emulator') {
          send(owner, { type: 'piral-superseded', piral: other, by: piral });
        }
      }
    } else {
      const shell = findPiral(piral.name, connection);

      if (shell?.kind === 'shell') {
        send(connection, { type: 'piral-superseded', piral, by: shell });
      }
    }

    resolveReservation(piral.name);
  };

  const handleCommand = (connection: Connection, command: BeaconCommand): any => {
    switch (command.type) {
      case 'add-piral': {
        const piral: BeaconPiralInstance = { kind: 'shell', ...command.piral, id: nextId('piral') };
        // respond first, such that the owner knows the id before any event regarding the instance
        respond(connection, command.id, piral);
        addPiral(connection, piral);
        return deferred;
      }
      case 'update-piral': {
        const entry = pirals.get(command.piralId);

        if (!entry || entry.owner !== connection) {
          throw new Error(`The Piral instance "${command.piralId}" is not registered by this client.`);
        }

        entry.piral = { ...entry.piral, ...command.piral, id: entry.piral.id, kind: entry.piral.kind };
        return entry.piral;
      }
      case 'remove-piral': {
        const entry = pirals.get(command.piralId);

        if (!entry || entry.owner !== connection) {
          throw new Error(`The Piral instance "${command.piralId}" is not registered by this client.`);
        }

        removePiral(command.piralId);
        return undefined;
      }
      case 'find-piral':
        return findPiral(command.name, connection);
      case 'acquire-piral':
        acquire(connection, command.id, command.name);
        return deferred;
      case 'release-piral': {
        if (reservations.get(command.name)?.owner === connection) {
          passReservation(command.name);
        }

        return undefined;
      }
      case 'install-pilet': {
        const host = pirals.get(command.piralId);

        if (!host) {
          throw new Error(`The Piral instance "${command.piralId}" is not debugged (any more).`);
        }

        const pilet: BeaconPilet = { ...command.pilet, id: nextId('pilet'), piral: host.piral.id };
        pilets.set(pilet.id, { pilet, owner: connection });
        send(host.owner, { type: 'pilet-installed', pilet });
        return { pilet, piral: host.piral };
      }
      case 'update-pilet': {
        const entry = pilets.get(command.piletId);

        if (!entry || entry.owner !== connection) {
          throw new Error(`The pilet "${command.piletId}" is not installed by this client.`);
        }

        entry.pilet = { ...entry.pilet, ...command.pilet, id: entry.pilet.id, piral: entry.pilet.piral };
        const host = pirals.get(entry.pilet.piral);

        if (host) {
          send(host.owner, { type: 'pilet-updated', pilet: entry.pilet });
        }

        return entry.pilet;
      }
      case 'uninstall-pilet': {
        const entry = pilets.get(command.piletId);

        if (!entry || entry.owner !== connection) {
          throw new Error(`The pilet "${command.piletId}" is not installed by this client.`);
        }

        removePilet(command.piletId);
        return undefined;
      }
      case 'list':
        return getState();
      case 'subscribe':
        connection.subscribed = true;
        return getState();
      case 'unsubscribe':
        connection.subscribed = false;
        return undefined;
      default:
        throw new Error(`Unknown command "${(command as any)?.type}".`);
    }
  };

  const mutatingCommands: Array<BeaconCommand['type']> = [
    'add-piral',
    'update-piral',
    'remove-piral',
    'install-pilet',
    'update-pilet',
    'uninstall-pilet',
  ];

  const scheduleShutdown = (timeout: number) => {
    clearTimeout(shutdownTimer);
    shutdownTimer = setTimeout(() => {
      if (connections.size === 0) {
        close();
      }
    }, timeout);
  };

  const wss = new WebSocketServer({
    port,
    host,
    // browsers always send an origin - only local processes (e.g., the piral-cli) should talk to the beacon
    verifyClient: (info: { req: IncomingMessage }) => !info.req.headers.origin,
  });

  const close = () =>
    new Promise<void>((resolve) => {
      clearTimeout(shutdownTimer);

      for (const { socket } of connections) {
        socket.terminate();
      }

      wss.close(() => {
        notifyClosed();
        resolve();
      });
    });

  const disconnect = (connection: Connection) => {
    connections.delete(connection);
    let changed = false;

    for (const [id, { owner }] of pilets) {
      if (owner === connection) {
        removePilet(id);
        changed = true;
      }
    }

    for (const [id, { owner }] of pirals) {
      if (owner === connection) {
        removePiral(id);
        changed = true;
      }
    }

    for (const [name, reservation] of reservations) {
      reservation.waiters = reservation.waiters.filter((m) => m.connection !== connection);

      if (reservation.owner === connection) {
        passReservation(name);
      }
    }

    if (changed) {
      broadcastChange();
    }

    if (connections.size === 0) {
      scheduleShutdown(idleTimeout);
    }
  };

  wss.on('connection', (socket) => {
    const connection: Connection = { socket, subscribed: false };
    connections.add(connection);
    clearTimeout(shutdownTimer);

    socket.on('message', (data) => {
      let command: BeaconCommand;

      try {
        command = JSON.parse(data.toString());
      } catch {
        return;
      }

      if (!command || typeof command !== 'object' || typeof command.id !== 'string') {
        return;
      }

      try {
        const result = handleCommand(connection, command);

        if (result !== deferred) {
          respond(connection, command.id, result);
        }

        if (mutatingCommands.includes(command.type)) {
          broadcastChange();
        }
      } catch (err) {
        send(connection, { type: 'response', ref: command.id, ok: false, error: err?.message ?? `${err}` });
      }
    });

    socket.on('close', () => disconnect(connection));

    socket.on('error', () => {
      // ignore - the close event will follow
    });

    send(connection, { type: 'hello', protocol: beaconProtocol, version: beaconProtocolVersion, pid: process.pid });
  });

  return new Promise<BeaconServer>((resolve, reject) => {
    wss.once('error', reject);
    wss.once('listening', () => {
      wss.off('error', reject);
      scheduleShutdown(startupTimeout);
      resolve({ closed, getState, close });
    });
  });
}
