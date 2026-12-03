import { createServer, Server } from 'http';
import { describe, it, expect, afterEach } from 'vitest';
import { WebSocket } from 'ws';
import { startBeaconServer } from './server';
import { connectBeacon, BeaconClient } from './client';
import { createBeaconHost } from './host';
import { attachPilets } from './pilet';
import { coordinatePilets, PiletServer } from './coordinator';
import { getPort } from '../external';

const piralInfo = {
  name: 'my-app',
  version: '1.0.0',
  root: '/app',
  port: 1234,
  publicUrl: '/',
  url: 'http://localhost:1234/',
  pid: 1,
};

const piletInfo = {
  name: 'my-pilet',
  version: '1.0.0',
  root: '/pilet',
  bundleDir: '/pilet/dist',
  bundleName: 'index.js',
  pid: 2,
};

// the pilets need a package.json in their root
const piletRoot = process.cwd();

function delay(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(condition: () => boolean, timeout = 3000) {
  const start = Date.now();

  while (!condition()) {
    if (Date.now() - start > timeout) {
      throw new Error('Condition not met in time.');
    }

    await delay(10);
  }
}

function nextEvent<T = any>(client: BeaconClient, type: any) {
  return new Promise<T>((resolve) => {
    const handler = (ev: T) => {
      client.off(type, handler as any);
      resolve(ev);
    };
    client.on(type, handler as any);
  });
}

function createFakeBundler(dir: string) {
  const listeners: Array<(args: any) => void> = [];
  return {
    bundle: { dir, name: 'index.js', hash: '' },
    start() {},
    stop: () => Promise.resolve(),
    ready: () => Promise.resolve(),
    on(cb: (args: any) => void) {
      listeners.push(cb);
    },
    off(cb: (args: any) => void) {
      listeners.splice(listeners.indexOf(cb), 1);
    },
    emit() {
      listeners.forEach((cb) => cb({}));
    },
  };
}

interface FakeServer extends PiletServer {
  running: boolean;
  served: Array<any>;
}

function createFakeServerFactory(port: number) {
  const servers: Array<FakeServer> = [];
  const startServer = async (_open: boolean, pilets: Array<any>) => {
    const server: FakeServer = {
      port,
      https: false,
      running: true,
      served: pilets,
      update(pilets) {
        server.served = pilets;
      },
      async stop() {
        server.running = false;
      },
    };
    servers.push(server);
    return server;
  };
  return { servers, startServer };
}

describe('Beacon', () => {
  const cleanup: Array<() => any> = [];

  afterEach(async () => {
    await Promise.all(cleanup.splice(0, cleanup.length).map((fn) => fn()));
  });

  async function setup(idleTimeout = 3000) {
    const port = await getPort();
    const server = await startBeaconServer({ port, idleTimeout });
    cleanup.push(() => server.close());
    return { port, server };
  }

  async function connect(port: number) {
    const client = await connectBeacon(port);
    cleanup.push(() => client?.close());
    return client;
  }

  function coordinate(client: BeaconClient, root: string, port: number) {
    const factory = createFakeServerFactory(port);
    const pilets = [{ root, bundler: createFakeBundler(`${root}/dist`) }];
    const coordinator = coordinatePilets({
      client,
      app: 'my-app',
      publicUrl: '/',
      open: false,
      getPilets: () => pilets,
      startServer: factory.startServer,
    });
    cleanup.push(() => coordinator.end());
    return { coordinator, pilets, ...factory };
  }

  describe('server', () => {
    it('connects to a running beacon', async () => {
      const { port } = await setup();
      const client = await connect(port);
      expect(client).toBeDefined();
      expect(client.connected).toBe(true);
      expect(await client.list()).toEqual({ pirals: [], pilets: [] });
    });

    it('does not use the beacon if the port is occupied by something else', async () => {
      const port = await getPort();
      const server: Server = createServer((_, res) => res.end('hello'));
      await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
      cleanup.push(() => new Promise((resolve) => server.close(resolve)));

      const client = await connect(port);
      expect(client).toBeUndefined();
    });

    it('refuses connections from browsers', async () => {
      const { port } = await setup();
      const socket = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { origin: 'http://evil.com' } });
      const result = await new Promise((resolve) => {
        socket.on('open', () => resolve('open'));
        socket.on('error', () => resolve('error'));
      });
      expect(result).toBe('error');
    });

    it('finds registered Piral instances from other clients only', async () => {
      const { port } = await setup();
      const shell = await connect(port);
      const pilet = await connect(port);
      const piral = await shell.addPiral({ ...piralInfo, kind: 'shell' });

      expect(piral.id).toBeTruthy();
      expect(await pilet.findPiral('my-app')).toEqual(piral);
      expect(await pilet.findPiral('other-app')).toBeFalsy();
      expect(await shell.findPiral('my-app')).toBeFalsy();
    });

    it('prefers a directly debugged shell over an emulator', async () => {
      const { port } = await setup();
      const emulator = await connect(port);
      const shell = await connect(port);
      const pilet = await connect(port);
      await emulator.addPiral({ ...piralInfo, kind: 'emulator' });
      const piral = await shell.addPiral({ ...piralInfo, kind: 'shell' });
      expect((await pilet.acquirePiral('my-app')).piral).toEqual(piral);
    });

    it('forwards pilet installation, update, and removal to the Piral instance', async () => {
      const { port } = await setup();
      const shell = await connect(port);
      const pilet = await connect(port);
      const piral = await shell.addPiral({ ...piralInfo, kind: 'shell' });

      const installed = nextEvent(shell, 'pilet-installed');
      const result = await pilet.installPilet(piral.id, piletInfo);
      expect(result.piral.id).toBe(piral.id);
      expect((await installed).pilet).toEqual(result.pilet);

      const updated = nextEvent(shell, 'pilet-updated');
      await pilet.updatePilet(result.pilet.id, { bundleName: 'main.js' });
      expect((await updated).pilet.bundleName).toBe('main.js');

      const uninstalled = nextEvent(shell, 'pilet-uninstalled');
      await pilet.uninstallPilet(result.pilet.id);
      expect((await uninstalled).pilet.id).toBe(result.pilet.id);
      expect((await shell.list()).pilets).toEqual([]);
    });

    it('fails to install a pilet into an unknown Piral instance', async () => {
      const { port } = await setup();
      const pilet = await connect(port);
      await expect(pilet.installPilet('piral-unknown', piletInfo)).rejects.toThrow();
    });

    it('removes the pilets of a disconnected client and informs the Piral instance', async () => {
      const { port } = await setup();
      const shell = await connect(port);
      const pilet = await connect(port);
      const piral = await shell.addPiral({ ...piralInfo, kind: 'shell' });
      await pilet.installPilet(piral.id, piletInfo);

      const uninstalled = nextEvent(shell, 'pilet-uninstalled');
      pilet.close();
      expect((await uninstalled).pilet.name).toBe('my-pilet');
      expect((await shell.list()).pilets).toEqual([]);
    });

    it('informs the pilets if their Piral instance is gone', async () => {
      const { port } = await setup();
      const shell = await connect(port);
      const pilet = await connect(port);
      const piral = await shell.addPiral({ ...piralInfo, kind: 'shell' });
      await pilet.installPilet(piral.id, piletInfo);

      const removed = nextEvent(pilet, 'piral-removed');
      shell.close();
      expect((await removed).piral.id).toBe(piral.id);
      expect(await pilet.list()).toEqual({ pirals: [], pilets: [] });
    });

    it('gives the claim to start a Piral instance to a single client only', async () => {
      const { port } = await setup();
      const first = await connect(port);
      const second = await connect(port);

      expect(await first.acquirePiral('my-app')).toEqual({ claim: true });

      let waited: any = undefined;
      second.acquirePiral('my-app').then((r) => (waited = r));
      await delay();
      expect(waited).toBeUndefined();

      const piral = await first.addPiral({ ...piralInfo, kind: 'emulator' });
      await until(() => waited !== undefined);
      expect(waited).toEqual({ piral });
    });

    it('passes the claim on if the claiming client is gone', async () => {
      const { port } = await setup();
      const first = await connect(port);
      const second = await connect(port);
      const third = await connect(port);
      await first.acquirePiral('my-app');

      const results: Array<any> = [];
      second.acquirePiral('my-app').then((r) => results.push(['second', r]));
      third.acquirePiral('my-app').then((r) => results.push(['third', r]));
      await delay();
      first.close();

      await until(() => results.length === 1);
      expect(results[0]).toEqual(['second', { claim: true }]);

      const piral = await second.addPiral({ ...piralInfo, kind: 'emulator' });
      await until(() => results.length === 2);
      expect(results[1]).toEqual(['third', { piral }]);
    });

    it('passes the claim on if the claiming client releases it', async () => {
      const { port } = await setup();
      const first = await connect(port);
      const second = await connect(port);
      await first.acquirePiral('my-app');

      const result = second.acquirePiral('my-app');
      await delay();
      await first.releasePiral('my-app');
      expect(await result).toEqual({ claim: true });
    });

    it('tells an emulator that the app shell is now debugged directly', async () => {
      const { port } = await setup();
      const emulator = await connect(port);
      const shell = await connect(port);
      const piral = await emulator.addPiral({ ...piralInfo, kind: 'emulator' });

      const superseded = nextEvent(emulator, 'piral-superseded');
      const shellPiral = await shell.addPiral({ ...piralInfo, port: 1235, kind: 'shell' });
      const ev = await superseded;
      expect(ev.piral.id).toBe(piral.id);
      expect(ev.by.id).toBe(shellPiral.id);
    });

    it('tells a new emulator right away if the app shell is debugged directly', async () => {
      const { port } = await setup();
      const shell = await connect(port);
      const emulator = await connect(port);
      await shell.addPiral({ ...piralInfo, kind: 'shell' });

      const superseded = nextEvent(emulator, 'piral-superseded');
      const piral = await emulator.addPiral({ ...piralInfo, kind: 'emulator' });
      expect((await superseded).piral.id).toBe(piral.id);
    });

    it('reports changes to subscribers', async () => {
      const { port } = await setup();
      const observer = await connect(port);
      const shell = await connect(port);
      await observer.subscribe();

      const changed = nextEvent(observer, 'changed');
      await shell.addPiral({ ...piralInfo, kind: 'shell' });
      expect((await changed).pirals).toHaveLength(1);
    });

    it('shuts down when the last client disconnected', async () => {
      const { port, server } = await setup(50);
      const client = await connect(port);
      client.close();
      await server.closed;
      const socket = new WebSocket(`ws://127.0.0.1:${port}`);
      const result = await new Promise((resolve) => {
        socket.on('open', () => resolve('open'));
        socket.on('error', () => resolve('error'));
      });
      expect(result).toBe('error');
    });
  });

  describe('host and pilets', () => {
    it('integrates pilets into the host and reports when the host is gone', async () => {
      const { port } = await setup();
      const hostClient = await connect(port);
      const piletClient = await connect(port);
      const host = createBeaconHost(hostClient, 'shell');
      const updates: Array<Array<any>> = [];
      host.connect(({ pilets }) => updates.push(pilets));
      await host.announce(piralInfo);

      const bundler = createFakeBundler('/pilet/dist');
      const installed = nextEvent(hostClient, 'pilet-installed');
      let lost = false;
      const attachment = await attachPilets(piletClient, host.piral, [{ root: piletRoot, bundler }], () => {
        lost = true;
      });

      expect(attachment).toBeDefined();
      await installed;
      expect(host.remotePilets).toHaveLength(1);
      expect(host.remotePilets[0].bundler.bundle.dir).toBe('/pilet/dist');
      expect(updates[updates.length - 1]).toHaveLength(1);

      const updated = nextEvent(hostClient, 'pilet-updated');
      bundler.bundle.dir = '/pilet/dist2';
      bundler.emit();
      await updated;
      expect(host.remotePilets[0].bundler.bundle.dir).toBe('/pilet/dist2');

      const removed = nextEvent(piletClient, 'piral-removed');
      host.dispose();
      hostClient.close();
      await removed;
      expect(lost).toBe(true);
    });

    it('serves the local pilets before the remote pilets', async () => {
      const { port } = await setup();
      const hostClient = await connect(port);
      const piletClient = await connect(port);
      const host = createBeaconHost(hostClient, 'emulator');
      const local = { root: '/local', bundler: createFakeBundler('/local/dist') };
      let served: Array<any> = [];
      host.setLocalPilets([local]);
      host.connect(({ pilets }) => (served = pilets));
      await host.announce(piralInfo);

      await attachPilets(piletClient, host.piral, [{ root: piletRoot, bundler: createFakeBundler('/x') }], () => {});
      await until(() => served.length === 2);
      expect(served[0]).toBe(local);
      expect(served[1].root).toBe(piletRoot);
    });

    it('does not attach to a Piral instance that is gone', async () => {
      const { port } = await setup();
      const hostClient = await connect(port);
      const piletClient = await connect(port);
      const piral = await hostClient.addPiral({ ...piralInfo, kind: 'shell' });
      await hostClient.removePiral(piral.id);
      const bundler = createFakeBundler('/pilet/dist');
      let lost = false;
      const attachment = await attachPilets(piletClient, piral, [{ root: piletRoot, bundler }], () => {
        lost = true;
      });
      expect(attachment).toBeUndefined();
      expect(lost).toBe(false);
    });
  });

  describe('coordinator', () => {
    it('shares a single emulator between multiple pilet debug processes', async () => {
      const { port } = await setup();
      const a = coordinate(await connect(port), '/pilet-a', 1234);
      await a.coordinator.started;
      const b = coordinate(await connect(port), piletRoot, 1235);
      await b.coordinator.started;

      expect(a.servers).toHaveLength(1);
      expect(b.servers).toHaveLength(0);
      await until(() => a.servers[0].served.length === 2);
      expect(a.servers[0].served.map((m) => m.root)).toEqual(['/pilet-a', piletRoot]);
    });

    it('starts only one emulator if processes start at the same time', async () => {
      const { port } = await setup();
      const [clientA, clientB, clientC] = await Promise.all([connect(port), connect(port), connect(port)]);
      const all = [
        coordinate(clientA, piletRoot, 1),
        coordinate(clientB, piletRoot, 2),
        coordinate(clientC, piletRoot, 3),
      ];
      await Promise.all(all.map((m) => m.coordinator.started));
      expect(all.flatMap((m) => m.servers)).toHaveLength(1);
    });

    it('takes over the emulator when the hosting process stops', async () => {
      const { port } = await setup();
      const clientA = await connect(port);
      const a = coordinate(clientA, '/pilet-a', 1234);
      await a.coordinator.started;
      const b = coordinate(await connect(port), piletRoot, 1235);
      await b.coordinator.started;
      expect(b.servers).toHaveLength(0);

      await a.coordinator.end();
      clientA.close();

      await until(() => b.servers.length === 1);
      expect(a.servers[0].running).toBe(false);
      expect(b.servers[0].running).toBe(true);
    });

    it('moves the pilets to the app shell once it is debugged directly', async () => {
      const { port } = await setup();
      const a = coordinate(await connect(port), piletRoot, 1234);
      await a.coordinator.started;
      const b = coordinate(await connect(port), piletRoot, 1234);
      await b.coordinator.started;
      expect(a.servers).toHaveLength(1);

      const shellClient = await connect(port);
      const shell = createBeaconHost(shellClient, 'shell');
      let served: Array<any> = [];
      shell.connect(({ pilets }) => (served = pilets));
      await shell.announce({ ...piralInfo, port: 1300, url: 'http://localhost:1300/' });

      await until(() => served.length === 2);
      expect(a.servers[0].running).toBe(false);
      expect(b.servers).toHaveLength(0);
    });

    it('keeps a single emulator when the beacon is replaced', async () => {
      const { port, server } = await setup();
      const a = coordinate(await connect(port), '/pilet-a', 1234);
      await a.coordinator.started;
      const b = coordinate(await connect(port), piletRoot, 1235);
      await b.coordinator.started;
      await until(() => a.servers[0].served.length === 2);

      await server.close();
      const replacement = await startBeaconServer({ port });
      cleanup.push(() => replacement.close());

      await until(() => replacement.getState().pilets.length === 1);
      expect(a.servers).toHaveLength(1);
      expect(a.servers[0].running).toBe(true);
      expect(b.servers).toHaveLength(0);
      expect(replacement.getState().pirals).toHaveLength(1);
      await until(() => a.servers[0].served.length === 2);
    });

    it('registers a directly debugged shell again when the beacon is replaced', async () => {
      const { port, server } = await setup();
      const shellClient = await connect(port);
      const shell = createBeaconHost(shellClient, 'shell');
      await shell.announce(piralInfo);

      await server.close();
      const replacement = await startBeaconServer({ port });
      cleanup.push(() => replacement.close());

      await until(() => replacement.getState().pirals.length === 1);
      expect(replacement.getState().pirals[0].kind).toBe('shell');
    });

    it('serves the pilets on its own if no beacon can be reached any more', async () => {
      const { port, server } = await setup();
      const a = coordinate(await connect(port), '/pilet-a', 1234);
      await a.coordinator.started;
      const b = coordinate(await connect(port), piletRoot, 1235);
      await b.coordinator.started;

      // something else takes the port of the beacon
      await server.close();
      const blocker: Server = createServer((_, res) => res.end('hello'));
      await new Promise<void>((resolve) => blocker.listen(port, '127.0.0.1', resolve));
      cleanup.push(() => new Promise((resolve) => blocker.close(resolve)));

      await until(() => b.servers.length === 1, 8000);
      expect(a.servers).toHaveLength(1);
      expect(a.servers[0].running).toBe(true);
      await until(() => a.servers[0].served.length === 1);
    }, 15000);

    it('re-installs the pilets when they have been rebuilt', async () => {
      const { port } = await setup();
      const hostClient = await connect(port);
      const a = coordinate(hostClient, '/pilet-a', 1234);
      await a.coordinator.started;
      const b = coordinate(await connect(port), piletRoot, 1235);
      await b.coordinator.started;
      await until(() => a.servers[0].served.length === 2);
      const before = a.servers[0].served[1];

      b.pilets[0] = { root: piletRoot, bundler: createFakeBundler('/rebuilt') };
      b.coordinator.refresh();

      await until(() => a.servers[0].served.length === 2 && a.servers[0].served[1] !== before);
      expect(a.servers[0].served[1].bundler.bundle.dir).toBe('/rebuilt');
    });
  });
});
