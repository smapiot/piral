import { Readable } from 'stream';
import { resolve, relative } from 'path';
import { log } from './log';
import { tar } from '../external';
import { PackageFiles } from '../types';

/**
 * Creates an npm-style tgz.
 */
export function createTgz(file: string, cwd: string, files: Array<string>) {
  return tar.create(
    {
      file,
      cwd,
      prefix: 'package/',
      portable: true,
      follow: true,
      gzip: {
        level: 9,
      },
      mtime: new Date('1985-10-26T08:15:00.000Z'),
    },
    files,
  );
}

export function createTarball(sourceDir: string, targetDir: string, targetFile: string) {
  const folder = relative(targetDir, sourceDir);
  log('generalDebug_0003', `Create archive "${targetFile}" in "${targetDir}" containing "${folder}".`);
  return tar.create(
    {
      file: resolve(targetDir, targetFile),
      cwd: targetDir,
    },
    [folder],
  );
}

export function unpackTarball(sourceDir: string, sourceFile: string) {
  log('generalDebug_0003', `Extract files from "${sourceFile}" in "${sourceDir}".`);
  return tar.extract({
    file: resolve(sourceDir, sourceFile),
    keep: false,
    cwd: sourceDir,
  });
}

export async function unpackGzTar(stream: NodeJS.ReadableStream): Promise<PackageFiles> {
  const files: PackageFiles = {};
  log('generalDebug_0003', `Unpacking the stream ...`);

  for await (const entry of tar.entries(new Readable().wrap(stream))) {
    log('generalDebug_0003', `Found entry "${entry.path}" in packed content.`);
    files[entry.path] = Buffer.from(await entry.arrayBuffer());
  }

  return files;
}
