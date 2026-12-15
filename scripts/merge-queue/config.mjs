// Reads .github/merge-queue.json from the checked-out default branch.
import { readFileSync } from 'node:fs';

export const MODES = ['off', 'dry-run', 'shadow', 'on'];

// A mistyped mode must not quietly behave like 'on'.
export function loadConfig(path = '.github/merge-queue.json') {
  const config = JSON.parse(readFileSync(path, 'utf8'));
  if (!MODES.includes(config.mode)) throw new Error(`merge-queue.json: mode must be one of ${MODES.join(', ')}, not "${config.mode}"`);
  return config;
}
