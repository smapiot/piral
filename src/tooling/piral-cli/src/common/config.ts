import { homedir } from 'os';
import { resolve } from 'path';
import { readFile, writeFile } from 'fs/promises';
import { appName, defaultBeaconPort, defaultRegistry } from './constants';
import { log } from './log';
import { rc } from '../external';
import { AuthConfig, SourceLanguage, NpmClientType, PiletSchemaVersion } from '../types';

export interface PiralCliConfig {
  /**
   * Key to be used for all servers in case there is
   * no specialized key in apiKeys specified.
   */
  apiKey?: string;
  /**
   * Feed URL to API key specifications.
   */
  apiKeys?: Record<string, string>;
  /**
   * Emulator URL to auth options mapping.
   */
  auth?: Record<string, AuthConfig>;
  /**
   * URL to be used for publishing a pilet in case
   * there is no specialized key in url specified.
   */
  url?: string;
  /**
   * Path to a custom certificate file.
   */
  cert?: string;
  /**
   * Selects the default npm client to use.
   */
  npmClient?: NpmClientType;
  /**
   * Selects the default bundler to use, if
   * none given and found.
   */
  bundler?: string;
  /**
   * Selects the default pilet API path to use.
   */
  piletApi?: string;
  /**
   * Sets the validators configuration for a Piral instance.
   */
  validators?: Record<string, any>;
  /**
   * Sets the schema version to be used for pilets.
   */
  schemaVersion?: PiletSchemaVersion;
  /**
   * Automatically open the browser.
   */
  openBrowser?: boolean;
  /**
   * Port number.
   */
  port?: number;
  /**
   * Forces the set port to be used, otherwise exists with an error.
   */
  strictPort?: boolean;
  /**
   * Uses the beacon to coordinate multiple debug processes.
   */
  beacon?: boolean;
  /**
   * The port of the beacon (WebSocket) server. Every debug process
   * using the same port shares the same beacon.
   */
  beaconPort?: number;
  /**
   * Template language.
   */
  language?: SourceLanguage;
  /**
   * Host name.
   */
  host?: string;
  /**
   * Npm registry.
   */
  registry?: string;
  /**
   * Allow self-signed certificates.
   */
  allowSelfSigned?: boolean;
}

export const config: PiralCliConfig = rc(
  appName,
  {
    apiKey: undefined,
    apiKeys: {},
    auth: {},
    url: undefined,
    cert: undefined,
    npmClient: 'npm' as const,
    bundler: 'webpack5' as const,
    piletApi: '/$pilet-api',
    validators: {},
    schemaVersion: 'v2' as const,
    openBrowser: false,
    allowSelfSigned: false,
    port: 1234,
    strictPort: false,
    beacon: true,
    beaconPort: defaultBeaconPort,
    language: 'ts' as const,
    host: 'localhost',
    registry: defaultRegistry,
  },
  {},
);

function mergeConfig<T extends keyof PiralCliConfig>(
  existing: PiralCliConfig,
  area: T,
  value: Partial<PiralCliConfig[T]>,
) {
  const current = existing[area];

  // update already existing config
  Object.assign(existing, {
    [area]:
      typeof current === 'object'
        ? {
            ...current,
            ...value,
          }
        : value,
  });
}

export async function updateConfig<T extends keyof PiralCliConfig>(area: T, value: Partial<PiralCliConfig[T]>) {
  // update already existing config
  mergeConfig(config, area, value);

  // update user-global config
  const path = resolve(homedir(), `.${appName}rc`);
  const content = await readFile(path, 'utf8').catch(() => '{}');
  const configFile = JSON.parse(content);
  mergeConfig(configFile, area, value);
  await writeFile(path, JSON.stringify(configFile, undefined, 2), 'utf8');
}

/**
 * Gets the configured port of the beacon. RC files in the INI format
 * (or environment variables) provide strings, hence the conversion.
 */
export function getBeaconPort(): number {
  const value = config.beaconPort;
  const port = typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? +value : value;

  if (typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536) {
    return port;
  }

  log('generalWarning_0001', `The configured beacon port "${value}" is invalid. Using ${defaultBeaconPort} instead.`);
  return defaultBeaconPort;
}
