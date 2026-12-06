import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SSH_TRANSFER_LIMIT } from '../shared/ssh-execution';
import { DomainError } from '../shared/workspace-contracts';
import { openLocalFile } from './local-file-open';

const DAY = 24 * 60 * 60 * 1000;

// A file on an SSH execution machine cannot be opened by a local App directly. After the
// remote side has scope-checked and read it, keep a private local copy and open that.
// Copies live under <home>/remote-files/<conversation>/ and are removed after a day.
export async function openRemoteCopy(home: string, conversationId: string, file: unknown): Promise<string> {
  const { name, data } = (file ?? {}) as { name?: unknown; data?: unknown };
  if (typeof name !== 'string' || !name || name.length > 255 || /[\\/\0]/.test(name) || name === '.' || name === '..' ||
      typeof data !== 'string' || data.length > Math.ceil(SSH_TRANSFER_LIMIT / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data))
    throw new DomainError('remote_file_invalid', 502, 'The remote file could not be transferred');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > SSH_TRANSFER_LIMIT) throw new DomainError('file_size', 413, 'File is too large to open from the remote machine');
  const root = join(home, 'remote-files', conversationId);
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (const entry of await readdir(root).catch(() => [] as string[])) {
    const info = await stat(join(root, entry)).catch(() => null);
    if (info && Date.now() - info.mtimeMs > DAY) await rm(join(root, entry), { recursive: true, force: true });
  }
  const directory = join(root, randomUUID());
  await mkdir(directory, { mode: 0o700 });
  const path = join(directory, name);
  await writeFile(path, bytes, { mode: 0o600, flag: 'wx' });
  await openLocalFile(path);
  return path;
}
