import { lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MediaItem, OutputFile, OutputSink } from '../core/types.js';

async function ensureChildDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (!(await lstat(path)).isDirectory()) throw new Error('Invalid local media output directory');
}

export async function writeLocalOutputs(root: string, files: OutputFile[], folderPath = ''): Promise<string[]> {
  const segments = folderPath.split('/').filter(segment => segment && segment !== '.')
    .map(segment => segment.replace(/[^\w฀-๿ .-]/g, '_'));
  const names = files.map(file => file.name.replace(/[\\/]/g, '_'));
  if (segments.includes('..') || names.some(name => !name || name === '.' || name === '..')) {
    throw new Error('Invalid local media output name');
  }

  await mkdir(root, { recursive: true, mode: 0o700 });
  let output = await realpath(root);
  for (const segment of segments) {
    output = join(output, segment);
    await ensureChildDirectory(output);
  }
  // Stage privately before replacement so a previous file's mode is never inherited.
  const staging = await mkdtemp(join(output, '.media-output-'));
  try {
    for (const [index, file] of files.entries()) {
      await writeFile(join(staging, names[index]), file.content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    }
    for (const name of names) await rename(join(staging, name), join(output, name));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return names.map(name => join(root, ...segments, name));
}

export class FileSink implements OutputSink {
  readonly id = 'file';
  constructor(private readonly dir: string) {}
  async write(item: MediaItem, files: OutputFile[]): Promise<void> {
    await writeLocalOutputs(this.dir, files, item.folder_path);
  }
}
