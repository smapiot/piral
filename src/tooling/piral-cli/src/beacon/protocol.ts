/**
 * Identifies the beacon server when a client connects.
 */
export const beaconProtocol = 'piral-beacon';

/**
 * The version of the beacon protocol. Clients and servers
 * with a different version are not compatible.
 */
export const beaconProtocolVersion = 1;

/**
 * The kind of a debugged Piral instance:
 * - shell: the app shell is debugged directly (`piral debug`)
 * - emulator: the app shell is served for debugging pilets (`pilet debug`)
 */
export type BeaconPiralKind = 'shell' | 'emulator';

/**
 * A Piral instance (app shell) that is currently debugged and
 * registered at the beacon.
 */
export interface BeaconPiralInstance {
  /**
   * The id assigned by the beacon.
   */
  id: string;
  /**
   * The kind of debugging. A shell is always preferred over an emulator.
   */
  kind: BeaconPiralKind;
  /**
   * The name of the Piral instance, i.e., the package name.
   */
  name: string;
  /**
   * The version of the Piral instance.
   */
  version?: string;
  /**
   * The root directory of the Piral instance.
   */
  root: string;
  /**
   * The port of the debug server.
   */
  port: number;
  /**
   * The public URL (path) of the Piral instance.
   */
  publicUrl: string;
  /**
   * The full URL where the Piral instance can be accessed.
   */
  url: string;
  /**
   * The pid of the process debugging the Piral instance.
   */
  pid: number;
}

/**
 * A pilet that is debugged in another process and installed
 * into a debugged Piral instance via the beacon.
 */
export interface BeaconPilet {
  /**
   * The id assigned by the beacon.
   */
  id: string;
  /**
   * The id of the Piral instance where the pilet is installed.
   */
  piral: string;
  /**
   * The name of the pilet.
   */
  name: string;
  /**
   * The version of the pilet.
   */
  version?: string;
  /**
   * The root directory of the pilet, i.e., where its package.json is.
   */
  root: string;
  /**
   * The directory where the pilet's bundle is placed.
   */
  bundleDir: string;
  /**
   * The name of the pilet's main bundle file.
   */
  bundleName: string;
  /**
   * The pid of the process debugging the pilet.
   */
  pid: number;
}

export type BeaconPiralInput = Omit<BeaconPiralInstance, 'id'>;

export type BeaconPiletInput = Omit<BeaconPilet, 'id' | 'piral'>;

/**
 * The result of acquiring a Piral instance: either an existing
 * (debugged) instance to install pilets into, or the claim to
 * start (and register) an instance - which is only given to a
 * single client at a time.
 */
export type BeaconAcquireResult =
  { piral: BeaconPiralInstance; claim?: undefined } | { piral?: undefined; claim: true };

export interface BeaconState {
  pirals: Array<BeaconPiralInstance>;
  pilets: Array<BeaconPilet>;
}

/**
 * The commands that can be sent from a client to the beacon.
 * Each command has an id, which is referred to in the response.
 */
export type BeaconCommand =
  | { type: 'add-piral'; id: string; piral: BeaconPiralInput }
  | { type: 'update-piral'; id: string; piralId: string; piral: Partial<BeaconPiralInput> }
  | { type: 'remove-piral'; id: string; piralId: string }
  | { type: 'find-piral'; id: string; name: string }
  | { type: 'acquire-piral'; id: string; name: string }
  | { type: 'release-piral'; id: string; name: string }
  | { type: 'install-pilet'; id: string; piralId: string; pilet: BeaconPiletInput }
  | { type: 'update-pilet'; id: string; piletId: string; pilet: Partial<BeaconPiletInput> }
  | { type: 'uninstall-pilet'; id: string; piletId: string }
  | { type: 'list'; id: string }
  | { type: 'subscribe'; id: string }
  | { type: 'unsubscribe'; id: string };

export type BeaconCommandType = BeaconCommand['type'];

/**
 * The messages that can be sent from the beacon to a client.
 */
export type BeaconMessage =
  | { type: 'hello'; protocol: string; version: number; pid: number }
  | { type: 'response'; ref: string; ok: true; data?: any }
  | { type: 'response'; ref: string; ok: false; error: string }
  | { type: 'pilet-installed'; pilet: BeaconPilet }
  | { type: 'pilet-updated'; pilet: BeaconPilet }
  | { type: 'pilet-uninstalled'; pilet: BeaconPilet }
  | { type: 'piral-removed'; piral: BeaconPiralInstance }
  | { type: 'piral-superseded'; piral: BeaconPiralInstance; by: BeaconPiralInstance }
  | ({ type: 'changed' } & BeaconState);

export type BeaconMessageType = BeaconMessage['type'];

export type BeaconEvent<T extends BeaconMessageType> = Extract<BeaconMessage, { type: T }>;
