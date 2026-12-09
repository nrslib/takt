import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { StagedQuintReplay } from '../../models/machine-check-types.js';
import { readRegularFileNoFollow, writeNewPrivateFileWithMode } from '../../../shared/utils/private-file.js';
import { QUINT_MODEL_FILE, QUINT_TRACE_FILE, QUINT_TRACE_MAX_BYTES, quintArtifactSha256 } from '../../../shared/utils/quint-trace.js';

export function prepareQuintReplay(runRoot: string, inputPath: string, replay: StagedQuintReplay): string {
  const directory = join(realpathSync(runRoot), 'context', 'task', 'specifications');
  const files = [
    { ...replay.model, name: QUINT_MODEL_FILE, maxBytes: 512 * 1024 },
    { ...replay.trace, name: QUINT_TRACE_FILE, maxBytes: QUINT_TRACE_MAX_BYTES },
  ];
  const [, trace] = files.map(file => {
    if (realpathSync(file.path) !== join(directory, file.name)) throw new Error('Quint replay artifact is outside the run specification directory.');
    const entry = lstatSync(file.path);
    if (!entry.isFile() || entry.size === 0 || entry.size > file.maxBytes) throw new Error(`Invalid staged Quint replay artifact: ${file.name}`);
    const content = readRegularFileNoFollow(file.path, entry);
    if (quintArtifactSha256(content) !== file.sha256) throw new Error(`Staged Quint replay artifact changed: ${file.name}`);
    return content;
  });
  const tracePath = join(dirname(inputPath), QUINT_TRACE_FILE);
  writeNewPrivateFileWithMode(tracePath, trace!, 0o600);
  return tracePath;
}
