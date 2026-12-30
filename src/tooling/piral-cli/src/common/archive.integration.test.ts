import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createReadStream, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';
import * as tar from 'tar';
import { createTgz, unpackGzTar } from './archive';

describe('Archive streams', () => {
  let dir: string;

  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'piral-archive-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('creates and reads an npm-style archive', async () => {
    const file = join(dir, 'package.tgz');
    const content = Buffer.from([0, 1, 2, 255]);
    writeFileSync(join(dir, 'file.bin'), content);
    writeFileSync(join(dir, 'empty.txt'), '');

    await createTgz(file, dir, ['file.bin', 'empty.txt']);
    const files = await unpackGzTar(createReadStream(file));

    expect(files['package/file.bin']).toEqual(content);
    expect(files['package/empty.txt']).toEqual(Buffer.alloc(0));
    const entries: Array<{ path: string; mtime?: Date }> = [];
    await tar.list({ file, onEntry: (entry) => entries.push({ path: entry.path, mtime: entry.mtime }) });
    expect(entries).toEqual([
      { path: 'package/file.bin', mtime: new Date('1985-10-26T08:15:00.000Z') },
      { path: 'package/empty.txt', mtime: new Date('1985-10-26T08:15:00.000Z') },
    ]);
  });

  it('rejects stream errors', async () => {
    const error = new Error('read failed');
    const stream = new Readable({
      read() {
        this.destroy(error);
      },
    });

    await expect(unpackGzTar(stream)).rejects.toThrow('read failed');
  });

  it('rejects corrupt gzip data', async () => {
    await expect(unpackGzTar(Readable.from([Buffer.from([0x1f, 0x8b, 0x00])]))).rejects.toThrow();
  });

  it('rejects archive creation errors', async () => {
    await expect(createTgz(join(dir, 'missing', 'package.tgz'), dir, ['file.bin'])).rejects.toThrow();
  });
});
