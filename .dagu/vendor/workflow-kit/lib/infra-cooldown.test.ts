import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const connection = (nodes: object[]) => ({ nodes, totalCount: nodes.length,
  pageInfo: { hasNextPage: false, endCursor: nodes.length ? 'cursor' : null } });

test.each(['default', 'opt-out'])('exit-69 env/tool blocks with infrastructure cooldown %s', mode => {
  const root = mkdtempSync(join(tmpdir(), 'infra-cooldown-'));
  try {
    const lane = join(root, 'lane.env');
    const dags = join(root, 'dags');
    const state = join(root, 'state');
    const streak = join(state, 'infra-cooldown/42.json');
    const artifact = join(root, 'response.txt');
    writeFileSync(lane, `LANE_NAME=fixture\nREPO_ROOT=${root}\nSTATE_DIR=${state}\nGH_REPO=owner/fixture\n` +
      (mode === 'opt-out' ? 'INFRA_COOLDOWN=false\n' : ''));
    mkdirSync(dags);
    writeFileSync(join(dags, 'dag-rca.yaml'), 'steps: []\n');
    writeFileSync(join(root, 'dagu'), '#!/bin/sh\n[ "$3:$4" = enqueue:dag-rca ]\n', { mode: 0o755 });
    const labels = [{ name: 'keep-me' }];
    const pages = [{ data: { repository: { nameWithOwner: 'owner/fixture', issues: connection([{
      id: 'I_fixture', number: 42, state: 'OPEN', issueDependenciesSummary: { blockedBy: 0 },
      labels: connection(labels), issueFieldValues: connection([]),
    }]) } } }];
    const mutations = join(root, 'mutations');
    writeFileSync(join(root, 'gh'), `#!/bin/sh
if [ "$1:$2" = api:graphql ]; then
  printf '%s\\n' '${JSON.stringify(pages)}'
else
  printf '%s\\n' "$*" >> "$FIXTURE_MUTATIONS"
  exit 1
fi
`, { mode: 0o755 });
    const command = (group: string, step: string, ...args: string[]) => spawnSync(process.execPath,
      [cli, group, step, '--lane', lane, ...args], { encoding: 'utf8', env: { ...process.env,
        PATH: `${root}:${process.env.PATH}`, DAGU_DAGS_DIR: dags, DAGU_BIN: join(root, 'dagu'),
        REQUESTED_ISSUE: '', FIXTURE_MUTATIONS: mutations,
      } });
    const ok = (group: string, step: string, ...args: string[]) => {
      const result = command(group, step, ...args);
      expect(result.status, result.stderr).toBe(0);
      return result;
    };
    const select = (number: number) => expect(JSON.parse(ok('delivery', 'select').stdout)).toEqual({ number });

    select(42);
    for (const [index, kind] of ['env', 'tool'].entries()) {
      const run = ['--run-id', `blocked-${index}`, '--issue', '42'];
      const { path, run_state: runState } = JSON.parse(ok('delivery', 'reserve', ...run).stdout);
      // Seed a prepared, just-started child; exercise the actual verdict and failure handlers.
      mkdirSync(path);
      mkdirSync(join(runState, 'attempts/child'), { recursive: true });
      writeFileSync(join(runState, 'prepared.json'), '{}');
      const ledger = join(runState, 'attempt-ledger.json');
      const started = JSON.stringify({ count: 0, active: 'child' });
      writeFileSync(ledger, started);
      writeFileSync(join(runState, 'attempts/child/state.json'), JSON.stringify({ phase: 'begun', begin: { implement: true } }));
      writeFileSync(artifact, `VERDICT: BLOCKED ${kind}: Missing a fixture prerequisite\n`);
      const verified = command('attempt', 'verify-impl', ...run, '--attempt-id', 'child', '--artifact', artifact);
      expect(verified.status, verified.stderr).toBe(69);
      const failure = ['--stage', `reserve:0 verify_impl:${verified.status}`];
      ok('delivery', 'infrastructure', ...run, ...failure);
      expect(readFileSync(ledger, 'utf8')).toBe(started);
      expect(JSON.parse(readFileSync(join(runState, 'rca-infrastructure.json'), 'utf8')).detail).toContain(`${kind}: Missing a fixture prerequisite`);
      if (mode === 'opt-out') expect(() => readFileSync(streak)).toThrow(/ENOENT/);
      else {
        const record = readFileSync(streak, 'utf8');
        const { count, until } = JSON.parse(record);
        expect(count).toBe(index + 1);
        if (index === 0) expect(until).toBe(0);
        else expect(until).toBeGreaterThan(Date.now());
        ok('delivery', 'infrastructure', ...run, ...failure);
        expect(readFileSync(streak, 'utf8')).toBe(record);
      }
      ok('delivery', 'cleanup', ...run);
      rmSync(path, { recursive: true });
      select(index === 1 && mode === 'default' ? 0 : 42);
    }

    const next = ['--run-id', 'probe', '--issue', '42'];
    if (mode === 'default') {
      const result = command('delivery', 'reserve', ...next);
      expect(result.status, result.stderr).toBe(75);
      expect(result.stderr).toContain('infrastructure cooldown');
      // Expiry permits a probe; it doesn't require a label change or operator action.
      const record = JSON.parse(readFileSync(streak, 'utf8'));
      writeFileSync(streak, JSON.stringify({ ...record, until: 1 }));
      select(42);
    } else {
      // Opting out also ignores cooldown state left by a prior configuration.
      mkdirSync(join(state, 'infra-cooldown'), { recursive: true });
      writeFileSync(streak, JSON.stringify({ count: 2, until: Date.now() + 1_800_000, runId: 'prior' }));
      select(42);
    }
    ok('delivery', 'reserve', ...next);
    expect(() => readFileSync(mutations)).toThrow(/ENOENT/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
