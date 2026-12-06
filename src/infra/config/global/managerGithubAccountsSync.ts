import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { hasCode } from '../../daemon/privateFile.js';
import { managerGithubConfigFilename, maxManagerGithubConfigBytes, parseManagerGithubConfig } from './managerGithubAccountConfig.js';

export function readManagerGithubAccountsSync(directory: string): Record<string, string> {
  const path = join(directory, managerGithubConfigFilename);
  let entry;
  try { entry = lstatSync(path); }
  catch (error) { if (hasCode(error, 'ENOENT')) return {}; throw error; }
  const target = entry.isSymbolicLink() ? realpathSync(path) : path;
  const fd = openSync(target, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('Daemon configuration is not a regular file');
    const bytes = Buffer.alloc(maxManagerGithubConfigBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (count === 0) break;
      size += count;
    }
    if (size === bytes.length) throw new Error('Daemon configuration exceeds capacity');
    return parseManagerGithubConfig(bytes.subarray(0, size).toString('utf8')).daemon.manager_github_accounts ?? {};
  } finally { closeSync(fd); }
}
