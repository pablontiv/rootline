import { constants, closeSync, fstatSync, openSync, readFileSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { checked, directory, EXIT, identifier, locked, lstat, options, positive, requireThat } from './runtime.mjs';

const limit = 1000;
const recordName = /^dag-run_[0-9]{8}_[0-9]{6}Z?_([A-Za-z0-9_-]+)$/;
const verify = condition => requireThat(condition, 'Dagu history does not cover the local run store; state left intact', EXIT.transient);

function verifyRecords(root, keep, current) {
  let foundCurrent = false;
  function visit(path, depth) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.name.startsWith('dag-run_')) {
        const id = recordName.exec(entry.name)?.[1];
        verify(entry.isDirectory() && id !== undefined && keep.has(id));
        if (id === current) foundCurrent = true;
      } else if (depth < 3 && (depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(entry.name) &&
          (entry.isDirectory() || entry.isSymbolicLink())) {
        // Descend only into date partitions. Dagu also keeps metadata directories in the store.
        verify(entry.isDirectory());
        visit(child, depth + 1);
      }
    }
  }
  verify(directory(root, { missing: true }));
  visit(root, 0);
  verify(foundCurrent);
}

export function prune(args) {
  const { positionals: [stateArg, dag, current, ...extra] } = options(args, {}, true);
  requireThat(stateArg && dag && current && !extra.length && identifier.test(dag) && identifier.test(current),
    'prune STATE_DIR DAG_NAME CURRENT_RUN_ID');
  const state = resolve(stateArg);
  if (!directory(state, { missing: true })) return;
  locked(state, () => {
    const entries = name => {
      const root = join(state, name);
      return directory(root, { missing: true }) ? readdirSync(root).map(entry => join(root, entry)) : [];
    };
    const runs = [...entries('runs'), ...entries('pi')];
    const leases = entries('reservations');
    if (!runs.length && !leases.length) return;
    const dagu = process.env.DAGU_BIN || process.env.DAGU_EXECUTABLE || 'dagu';
    const history = checked(dagu, ['--context', 'local', 'history', dag, '--from', '1970-01-01', '--limit', String(limit), '--format', 'json'], EXIT.transient);
    let records;
    try { records = JSON.parse(history); } catch { verify(false); }
    verify(Array.isArray(records) && records.length < limit &&
      records.every(item => typeof item?.dagRunId === 'string' && identifier.test(item.dagRunId)));
    const keep = new Set(records.map(item => item.dagRunId));
    verify(keep.has(current) && keep.size === records.length);
    const config = checked(dagu, ['--context', 'local', 'config'], EXIT.transient);
    const stores = [...config.matchAll(/^DAG runs:[ \t]+([^\r\n]+)\r?$/gm)];
    verify(stores.length === 1 && isAbsolute(stores[0][1]));
    verifyRecords(join(stores[0][1], dag, 'dag-runs'), keep, current);

    for (const path of runs) {
      const id = basename(path);
      if (!identifier.test(id) || keep.has(id) || !lstat(path)?.isDirectory()) continue;
      rmSync(path, { recursive: true });
      console.log(`Pruned delivery state: ${path}`);
    }
    for (const path of leases) {
      if (!positive.test(basename(path)) || !lstat(path)?.isFile()) continue;
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let id;
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024) continue;
        id = readFileSync(fd, 'utf8').replace(/\n+$/, '');
      } finally { closeSync(fd); }
      if (!identifier.test(id) || keep.has(id)) continue;
      unlinkSync(path);
      console.log(`Pruned orphan delivery reservation: ${path}`);
    }
  }, true);
}
