import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { checked, directory, EXIT, lstat, options, requireThat, text } from './runtime.mjs';

export function freeze(args) {
  const { values } = options(args, { repo: { type: 'string' }, output: { type: 'string' } });
  const repo = values.repo ?? process.env.REPO_ROOT;
  const output = values.output ?? process.env.DAGU_DIR;
  requireThat(text(repo) && text(output), 'freeze [--repo DIR (or REPO_ROOT)] [--output DIR (or DAGU_DIR)]');
  const source = resolve(repo, '.dagu');
  const dest = resolve(output);
  const rel = relative(source, dest);
  requireThat(rel && (rel === '..' || rel.startsWith(`..${sep}`) || /^(?:state|worktrees)\//.test(rel)),
    'Snapshot destination must be outside the archived tree');
  directory(source);
  directory(dirname(dest));
  const existing = lstat(dest);
  if (existing) {
    requireThat(existing.isDirectory(), 'Snapshot destination must be a real directory');
    return;
  }
  const stage = mkdtempSync(join(dirname(dest), '.workflow-kit-freeze-'));
  try {
    const archive = join(stage, 'snapshot.tar');
    const snapshot = join(stage, 'dagu');
    mkdirSync(snapshot, { mode: 0o700 });
    const env = { ...process.env, TAR_OPTIONS: '' };
    checked('tar', ['-C', source, '--anchored', '--exclude=./state', '--exclude=./worktrees', '-cf', archive, '.'], EXIT.unavailable, { env });
    checked('tar', ['-C', snapshot, '-xf', archive], EXIT.unavailable, { env });
    try { renameSync(snapshot, dest); }
    catch (error) { if (error.code !== 'ENOTEMPTY' || !lstat(dest)?.isDirectory()) throw error; }
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
