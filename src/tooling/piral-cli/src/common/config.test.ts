import { describe, it, expect, afterEach } from 'vitest';
import { config, getBeaconPort } from './config';
import { defaultBeaconPort } from './constants';

describe('CLI config', () => {
  const original = config.beaconPort;

  afterEach(() => {
    config.beaconPort = original;
  });

  it('uses the default beacon port if nothing is configured', () => {
    expect(getBeaconPort()).toBe(65230);
    expect(defaultBeaconPort).toBe(65230);
  });

  it('uses a configured numeric beacon port', () => {
    config.beaconPort = 40000;
    expect(getBeaconPort()).toBe(40000);
  });

  it('converts a beacon port given as string (e.g., from an INI rc file)', () => {
    config.beaconPort = '40001' as any;
    expect(getBeaconPort()).toBe(40001);
  });

  it('falls back to the default beacon port for invalid values', () => {
    config.beaconPort = 'abc' as any;
    expect(getBeaconPort()).toBe(65230);
    config.beaconPort = 70000;
    expect(getBeaconPort()).toBe(65230);
    config.beaconPort = 0;
    expect(getBeaconPort()).toBe(65230);
  });
});
