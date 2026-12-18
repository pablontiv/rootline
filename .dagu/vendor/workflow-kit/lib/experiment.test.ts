import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notifyRun } from './delivery.mjs';
import { experiment } from './experiment.mjs';
import { checked, run } from './runtime.mjs';

vi.mock(import('./runtime.mjs'), async importOriginal => {
  const runtime = await importOriginal();
  return { ...runtime, checked: vi.fn(runtime.checked), run: vi.fn(runtime.run) };
});

const runtime = await vi.importActual<typeof import('./runtime.mjs')>('./runtime.mjs');
const dag = 'example-experiment';
const issue = '42';
const runId = 'incident';
let root: string;
let lane: string;
let runState: string;
let review: string;
let labels: { name: string }[];

function file(path: string, value: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}

function read(name: string) {
  return JSON.parse(readFileSync(join(runState, name), 'utf8'));
}

function command(step: string, ...args: string[]) {
  return experiment([step, '--lane', lane, '--run-id', runId, '--issue', issue, ...args]);
}

function prepare(verdict: string, reviewVerdict = 'PASS', phase = 'offline_checked') {
  const report = `VERDICT: ${verdict}\nSummary: Offline checks completed.\n\nEvidence.\n`;
  const digest = createHash('sha256').update(report).digest('hex');
  const path = join(root, '.dagu', 'worktrees', `experiment-${issue}-${runId}`);
  mkdirSync(path, { recursive: true });
  file(join(runState, 'reservation.json'), JSON.stringify({ issue, path,
    branch: `example/experiment-${issue}-${runId}`, checkout: 'standalone' }));
  file(join(runState, '../../reservations', issue), `${runId}\n`);
  mkdirSync(join(runState, '../../pi', runId, 'runner'), { recursive: true });
  file(join(runState, 'prepared.json'), JSON.stringify({ base_commit: 'a'.repeat(40) }));
  file(join(runState, 'experiment.json'), JSON.stringify({ phase, digest, verdict }));
  file(join(runState, 'report.md'), report);
  file(join(runState, 'review', 'report.md'), report);
  file(review, `VERDICT: ${reviewVerdict}\n`);
}

function expectRca(kind: string, stage: string, releasable: boolean) {
  expect(read(`rca-${kind}.json`)).toMatchObject({ dag, issue, runId, stage, releasable,
    detail: expect.stringContaining(`Run artifacts: ${runState}`) });
  expect(run).toHaveBeenCalledWith('test-dagu', ['--context', 'local', 'enqueue', 'dag-rca', '--params',
    `LANE=example DAG=${dag} RUN_ID=${runId} ISSUE=${issue} KIND=${kind}`]);
  expect(run).not.toHaveBeenCalledWith(process.execPath, expect.arrayContaining(['notify']), expect.any(Object));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'experiment-test-'));
  lane = join(root, '.dagu', 'lane.env');
  runState = join(root, '.dagu', 'state', 'experiment', 'runs', runId);
  review = join(root, 'review.stdout');
  labels = [{ name: 'experiment' }];
  const dags = join(root, 'dags');
  file(lane, `LANE_NAME=example\nREPO_ROOT=${root}\nGH_REPO=owner/example\n`);
  file(join(dags, 'dag-rca.yaml'), 'steps: []\n');
  vi.stubEnv('DAGU_DAGS_DIR', dags);
  vi.stubEnv('DAGU_BIN', 'test-dagu');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.mocked(checked).mockImplementation((program, args, failure, options) => {
    if (program !== 'gh') return runtime.checked(program, args, failure, options);
    const command = args.slice(0, 2).join(' ');
    switch (command) {
      case 'api user': return '{"login":"bot"}';
      case 'api --paginate': return '[[]]';
      case 'issue view': return JSON.stringify({ labels, state: 'OPEN' });
      case 'issue edit':
        expect(read('escalation-hold.json')).toBe(!labels.some(label => label.name === 'blocked'));
        labels.push({ name: 'blocked' });
        return '';
      case 'issue comment':
      case 'issue close': return '';
      default: throw new Error(`Unexpected GitHub command: ${args.join(' ')}`);
    }
  });
  vi.mocked(run).mockImplementation((program, args, options) => {
    if (program === 'test-dagu' || program === process.execPath) {
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), pid: 0, output: [], signal: null };
    }
    return runtime.run(program, args, options);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('experiment RCA intake', () => {
  it('publishes and closes an approved FAIL without blocking or notifying', () => {
    prepare('FAIL');
    command('decide', '--artifact', review);
    expect(console.log).toHaveBeenCalledWith('{"verdict":"FAIL"}');
    expect(read('experiment.json')).toMatchObject({ phase: 'approved', verdict: 'FAIL' });
    command('publish');
    command('notify');
    expect(read('experiment.json')).toMatchObject({ phase: 'published', verdict: 'FAIL' });
    expect(checked).toHaveBeenCalledWith('gh', expect.arrayContaining(['issue', 'comment']),
      expect.any(Number), expect.objectContaining({ input: expect.stringContaining('Experiment verdict: **FAIL**') }));
    expect(checked).toHaveBeenCalledWith('gh', expect.arrayContaining(['issue', 'close']), expect.any(Number), expect.any(Object));
    expect(checked).not.toHaveBeenCalledWith('gh', expect.arrayContaining(['issue', 'edit']), expect.any(Number), expect.any(Object));
    expect(run).not.toHaveBeenCalledWith('test-dagu', expect.any(Array), expect.any(Object));
    expect(run).not.toHaveBeenCalledWith(process.execPath, expect.arrayContaining(['notify']), expect.any(Object));
  });

  it('routes approved INCONCLUSIVE to RCA with a workflow-owned hold', () => {
    prepare('INCONCLUSIVE');
    command('decide', '--artifact', review);
    expect(console.log).toHaveBeenCalledWith('{"verdict":"INCONCLUSIVE"}');
    expect(read('experiment.json')).toMatchObject({ phase: 'inconclusive', step: 'inconclusive',
      reason: 'Approved INCONCLUSIVE experiment routed to RCA' });
    command('escalate');
    expect(read('escalation-hold.json')).toBe(true);
    expectRca('experiment_inconclusive', 'inconclusive', true);
  });

  it('rejects direct publication of a previously approved INCONCLUSIVE', () => {
    prepare('INCONCLUSIVE', 'PASS', 'approved');
    expect(() => command('publish')).toThrow('Only PASS and FAIL experiment reports can be published');
    expect(checked).not.toHaveBeenCalled();
  });

  it('routes a rejected experiment to RCA and preserves an existing hold', () => {
    labels.push({ name: 'blocked' });
    prepare('PASS', 'FAIL evidence');
    command('decide', '--artifact', review);
    expect(console.log).toHaveBeenCalledWith('{"status":"rejected","verdict":"exhausted"}');
    command('escalate');
    expect(read('escalation-hold.json')).toBe(false);
    expectRca('experiment_escalation', 'independent review', false);
  });

  it('persists and enqueues an infrastructure handoff before reservation', () => {
    command('infrastructure', '--stage', 'reserve:69');
    expectRca('infrastructure', 'reserve:69', false);
    expect(checked).not.toHaveBeenCalled();
  });

  it('defers an incident without notifying when RCA is unregistered', () => {
    rmSync(join(root, 'dags', 'dag-rca.yaml'));
    prepare('INCONCLUSIVE');
    command('decide', '--artifact', review);
    command('escalate');
    expect(run).not.toHaveBeenCalledWith('test-dagu', expect.any(Array), expect.any(Object));
    expect(run).not.toHaveBeenCalledWith(process.execPath, expect.arrayContaining(['notify']), expect.any(Object));
    const dir = join(root, 'dags/.dag-rca/gate/deferred');
    expect(readdirSync(dir).map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')))).toEqual([
      expect.objectContaining({ event: expect.objectContaining({ runId, retry: expect.objectContaining({ kind: 'experiment_inconclusive' }) }) }),
    ]);
    expect(read('escalation-notified.json')).toBe(true);
  });
});

it('honors cause-specific notification state and receipt overrides', () => {
  const stateFile = join(root, 'cause.thread');
  const untrackedStartFile = join(root, 'cause.receipt');
  const c = { config: { root, name: 'example', repo: 'owner/example' }, runId, dag, issue, state: root };
  expect(notifyRun(c, 'incident', 'Root cause', true, { stateFile, untrackedStartFile })).toBe(true);
  expect(run).toHaveBeenCalledWith(process.execPath,
    expect.arrayContaining(['--state-file', stateFile, '--untracked-start-file', untrackedStartFile]), expect.any(Object));
});
