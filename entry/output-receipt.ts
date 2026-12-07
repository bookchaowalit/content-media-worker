import { constants } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';

export const OUTPUT_RECEIPT_CONTRACT = 'solo-empire.media-output-receipt.v1';

/** Append only a completion time. No filenames, job state or media contents enter this file. */
export async function recordOutputReceipt(path: string, completedAt: string): Promise<void> {
  if (new Date(completedAt).toISOString() !== completedAt) throw new Error('Invalid media completion timestamp');
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(path, flags, 0o600);
  try {
    const file = await handle.stat();
    if (!file.isFile() || file.nlink !== 1 || (file.mode & 0o077) !== 0) {
      throw new Error('Invalid private media output receipt file');
    }
    await handle.appendFile(`${JSON.stringify({ contract: OUTPUT_RECEIPT_CONTRACT, completed_at: completedAt })}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
}
