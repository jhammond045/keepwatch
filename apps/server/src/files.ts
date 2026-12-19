/**
 * Bounded reads of local files the owner points Keepwatch at (inventory seed, discovery and workload feeds). The
 * file is opened once without following a final symlink, must be a regular file, and is never read past `maxBytes`,
 * so a FIFO, a device or a huge file can't stall or exhaust the server.
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

export class FileTooLarge extends Error {}

/** What the open file looked like: used to skip feeds that haven't changed since the last read. */
export interface FileFingerprint {
  mtimeMs: number;
  size: number;
}

export async function readBoundedFile(
  path: string,
  maxBytes: number,
  options: { unchanged?: FileFingerprint } = {},
): Promise<{ text?: string; fingerprint: FileFingerprint }> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw Error('Not a regular file');
    if (info.size > maxBytes) throw new FileTooLarge('File too large');
    const fingerprint = { mtimeMs: info.mtimeMs, size: info.size };
    if (options.unchanged?.mtimeMs === fingerprint.mtimeMs && options.unchanged.size === fingerprint.size)
      return { fingerprint };
    // Read one byte past the limit, in case the file grew after the stat.
    const buffer = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > maxBytes) throw new FileTooLarge('File too large');
    return { text: buffer.subarray(0, size).toString('utf8'), fingerprint };
  } finally {
    await handle.close();
  }
}
