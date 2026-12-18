import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const pinMismatch = 'Candidate KIT_VERSION does not match the trusted pin';
const oldPin = `a4s@${'1'.repeat(40)}`;
const newPin = `a4s@${'2'.repeat(40)}`;

function replay(changeCandidatePin: boolean) {
  // Repository gates can run these tests under RCA_WORK for unrelated incidents.
  // Only stale-pin evidence supplies the identity for this local fixture.
  const incident = process.env.RCA_WORK
    ? JSON.parse(readFileSync(join(process.env.RCA_WORK, 'evidence.json'), 'utf8'))
    : undefined;
  const evidence = incident?.stage === 'gate' && incident.issue?.url &&
    incident.excerpts?.some((excerpt: string) => excerpt.includes(pinMismatch))
    ? incident : undefined;
  const runId = evidence?.current.runId ?? 'fixture-run';
  const issue = evidence ? new URL(evidence.issue.url).pathname.split('/').at(-1) : '1';
  const scratch = mkdtempSync(join(tmpdir(), 'attempt-base-pin-'));
  const root = join(scratch, 'origin');
  const path = join(root, '.dagu', 'worktrees', `issue-${issue}-${runId}`);
  const branch = `fixture/issue-${issue}-${runId}`;
  const state = join(scratch, 'state');
  const runState = join(state, 'runs', runId);
  const attemptDir = join(runState, 'attempts', 'revalidate');
  const lane = join(scratch, 'frozen-lane.env');
  const vendor = '.dagu/vendor/workflow-kit';
  function put(file: string, data: string, mode = 0o644) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data, { mode });
  }
  const json = (file: string, data: object) => put(file, JSON.stringify(data));
  const git = (cwd: string, ...args: string[]) => execFileSync('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', ...args,
  ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const step = (name: string) => spawnSync(process.execPath, [cli, 'attempt', name,
    '--lane', lane, '--run-id', runId, '--issue', issue, '--attempt-id', 'revalidate',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  function installPin(pin: string) {
    put(join(root, '.dagu/lane.env'), `KIT_VERSION=${pin}\n`);
    put(join(root, vendor, 'VERSION'), `${pin}\n`);
    put(join(root, vendor, 'SHA256SUMS'), execFileSync('sha256sum', ['VERSION', 'cli.mjs', 'bin/pi']
      .map(file => `${vendor}/${file}`), { cwd: root, encoding: 'utf8' }));
  }
  try {
    mkdirSync(root);
    git(root, 'init', '-q', '-b', 'main');
    put(join(root, vendor, 'cli.mjs'), '');
    put(join(root, vendor, 'bin/pi'), '#!/usr/bin/env bash\n', 0o755);
    put(join(root, '.dagu/hooks/gate-code.sh'), '#!/usr/bin/env bash\n');
    installPin(oldPin);
    git(root, 'add', '.dagu');
    git(root, 'commit', '-qm', 'original base');
    const original = git(root, 'rev-parse', 'HEAD');
    git(root, 'clone', '-q', '--', root, path);
    git(path, 'config', 'user.name', 'Fixture');
    git(path, 'config', 'user.email', 'fixture@example.invalid');
    git(path, 'config', 'commit.gpgSign', 'false');
    git(path, 'switch', '-qc', branch);
    put(join(path, '.dagu/candidate.txt'), 'unrelated workflow change\n');
    git(path, 'add', '.dagu/candidate.txt');
    git(path, 'commit', '-qm', 'approved candidate');

    installPin(newPin);
    git(root, 'add', '.dagu/lane.env', vendor);
    git(root, 'commit', '-qm', 'advance base with vendor update');
    const advanced = git(root, 'rev-parse', 'HEAD');
    if (changeCandidatePin) {
      git(path, 'fetch', '-q', 'origin', 'main');
      git(path, 'rebase', advanced);
      put(join(path, '.dagu/lane.env'), `KIT_VERSION=${oldPin}\n`);
      git(path, 'commit', '-qam', 'attempted pin-only change');
    }
    put(lane, `LANE_NAME=fixture\nREPO_ROOT=${root}\nSTATE_DIR=${state}\nGH_REPO=fixture/lane\nKIT_VERSION=${oldPin}\n`);
    json(join(runState, 'reservation.json'), { issue, path, branch, checkout: 'standalone' });
    json(join(runState, 'prepared.json'), { base_commit: original });
    json(join(runState, 'attempt-ledger.json'), { count: 3, revalidate: true, models: {} });
    put(join(state, 'reservations', issue), runId);
    const begin = step('begin');
    expect(begin.status, begin.stderr).toBe(0);
    expect(JSON.parse(begin.stdout)).toMatchObject({ implement: false, validate: true, count: 3 });
    for (const name of ['verify-impl', 'inspect', 'install']) {
      const result = step(name);
      expect(result.status, result.stderr).toBe(0);
    }
    const inspected = JSON.parse(readFileSync(join(attemptDir, 'state.json'), 'utf8'));
    expect(inspected).toMatchObject({ base: advanced, kit: { vendor: false } });
    expect(git(path, 'merge-base', 'HEAD', advanced)).toBe(advanced);

    const gate = step('gate');
    return { status: gate.status, log: readFileSync(join(attemptDir, 'gate.log'), 'utf8') + gate.stderr };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test('an unchanged candidate inherits the trusted pin of the new base during revalidation', () => {
  const gate = replay(false);
  expect(gate.status, gate.log).toBe(0);
});

test('a candidate pin edit without a re-vendor is still rejected against the base pin', () => {
  const gate = replay(true);
  expect(gate.status, gate.log).toBe(10);
  expect(gate.log).toContain(pinMismatch);
});
