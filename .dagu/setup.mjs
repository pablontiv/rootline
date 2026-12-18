import { lstatSync, mkdirSync, readlinkSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

try {
  const source = realpathSync(fileURLToPath(new URL('.', import.meta.url)));
  const directory = process.env.DAGU_DAGS_DIR ||
    join(process.env.DAGU_HOME || join(homedir(), '.dagu'), 'dags');
  const name = 'rootline.yaml';
  const target = join(source, name);
  if (!statSync(target, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Missing DAG: ${target}`);
  }

  mkdirSync(directory, { recursive: true });
  const dags = realpathSync(directory);
  const path = join(dags, name);
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (!existing) {
    symlinkSync(target, path);
    console.log(`Linked ${path} -> ${target}`);
  } else if (!existing.isSymbolicLink() || resolve(dags, readlinkSync(path)) !== target) {
    throw new Error(`Cannot register ${path}: occupied by a foreign file or link`);
  }
} catch (error) {
  console.error(`Rootline Dagu setup: ${error.message}`);
  process.exitCode = 1;
}
