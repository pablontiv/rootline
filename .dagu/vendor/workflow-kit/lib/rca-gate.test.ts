import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, test } from 'vitest';
import { auditLaneNotices } from './notice-audit.mjs';
import {
  admit, hasVerifiedOperatorEvidence, LIMIT, OPERATOR_REASONS, markFixed, validateAttemptRecord,
} from './rca-gate.mjs';

const dirs: string[] = [];
const fresh = () => {
  const dir = mkdtempSync(join(tmpdir(), 'rca-gate-test-'));
  dirs.push(dir);
  return dir;
};
const incident = (runId: string, extra = {}) => ({ repo: 'test/lane', cause: 'dhcp-lease', runId, ...extra });

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('failures one and two queue, three notifies and later failures are suppressed', () => {
  const dir = fresh();
  expect(LIMIT).toBe(3);
  expect(['a', 'b', 'c', 'd', 'e'].map(run => admit(dir, incident(run)).action))
    .toEqual(['queue', 'queue', 'notify', 'already-notified', 'already-notified']);
  const suppressed = readFileSync(join(dir, 'suppressed.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(suppressed.map(row => row.event.runId)).toEqual(['a', 'b', 'd', 'e']);
});

test('the decision includes all three distinct attempts', () => {
  const dir = fresh();
  admit(dir, incident('a'));
  admit(dir, incident('b'));
  expect(admit(dir, incident('c')).runs).toEqual(['a', 'b', 'c']);
});

test('replaying one run counts once in each dimension', () => {
  const dir = fresh();
  for (const cause of ['x', 'y', 'z']) {
    for (let i = 0; i < 10; i++) {
      expect(admit(dir, incident('same', { issue: 42, cause }))).toMatchObject({ action: 'queue', failures: 1 });
    }
  }
});

test('unrelated causes without an issue count independently', () => {
  const dir = fresh();
  for (const cause of ['x', 'y', 'z']) expect(admit(dir, incident(cause, { cause })).action).toBe('queue');
});

test('different causes for one issue reach the limit on the third run', () => {
  const dir = fresh();
  expect(['x', 'y', 'z'].map(cause => admit(dir, incident(cause, { issue: 42, cause })).action))
    .toEqual(['queue', 'queue', 'notify']);
  expect(admit(dir, incident('d', { issue: 42, cause: 'new' })).action).toBe('already-notified');
  expect(admit(dir, incident('e', { issue: 43, cause: 'z' })).action).toBe('already-notified');
});

test('a cause can reach the limit across issues and mark the current issue', () => {
  const dir = fresh();
  expect([737, 738, 738].map((issue, i) => admit(dir, incident(`run-${i}`, { issue })).action))
    .toEqual(['queue', 'queue', 'notify']);
  expect(admit(dir, incident('d', { issue: 738, cause: 'renamed' })).action).toBe('already-notified');
});

test('admission ignores caller claims about attempt count and delivery mode', () => {
  expect(admit(fresh(), incident('a', { attempts: 99, failures: 99, force: true, fallback: true })).action).toBe('queue');
});

test.each(['ambiguous', 'low-confidence', 'missing-evidence', 'review-rejected', 'credential-change', 'physical-evidence', undefined])(
  'uncertainty does not confer an operator exception (%s)', operatorReason => {
    expect(admit(fresh(), incident('a', { operatorReason, operatorEvidence: 'HTTP 403 on the Admin API' })).action).toBe('queue');
  },
);

test.each([
  ['permission', 'Compiled 403 modules', 'HTTP 403 Forbidden: INSUFFICIENT_SCOPES'],
  ['spending', "awk '{ print $1 }'", 'Billing limit exceeded: $25.00 USD/month'],
])('requires unambiguous %s evidence', (reason, unrelated, verified) => {
  expect(hasVerifiedOperatorEvidence(reason, unrelated)).toBe(false);
  expect(hasVerifiedOperatorEvidence(reason, verified)).toBe(true);
});

test.each([
  ['spending', 'Retry budget exhausted after 3 attempts', false],
  ['spending', 'src/billing/index.ts failed typecheck', false],
  ['spending', 'service charges $20', true],
  ['spending', 'HTTP 402', true],
  ['spending', 'payment required', true],
  ['spending', 'billing limit exceeded', true],
  ['spending', '$25.00 USD/month', true],
  ['spending', 'invoice overdue', true],
  ['permission', 'The requested URL returned error: 403', true],
  ['permission', 'HTTP/2 403', true],
  ['permission', 'HTTP Error 403', true],
  ['permission', 'HTTP 403 Forbidden', true],
  ['permission', 'INSUFFICIENT_SCOPES', true],
  ['permission', 'permission denied', true],
  ['permission', 'Compiled 403 modules', false],
] as const)('classifies %s evidence %j as %s', (reason, evidence, verified) => {
  expect(hasVerifiedOperatorEvidence(reason, evidence)).toBe(verified);
});

test.each([
  ['permission', 'HTTP 403: missing repo scope'],
  ['new-permission', 'HTTP 403: missing repo scope'],
  ['spending', 'Estimated charge is 25 USD'],
  ['physical-action', 'Reconnect the Ethernet cable'],
  ['unconfirmed-live-cleanup', 'Live PVE still lists VMID 42 after removal'],
  ['unconfirmed-hardware-cleanup', 'VMID 42 is visible after cleanup'],
])('operator exception %s needs evidence and can notify only once', (operatorReason, operatorEvidence) => {
  const dir = fresh();
  expect(hasVerifiedOperatorEvidence(operatorReason, ' ')).toBe(false);
  expect(admit(dir, incident('a', { operatorReason, operatorEvidence: 'Operator approval is needed' })))
    .toMatchObject({ action: 'queue', reason: 'unverified operator reason' });
  expect(admit(dir, incident('a', { operatorReason, operatorEvidence })).action).toBe('notify');
  expect(admit(dir, incident('b', { operatorReason, operatorEvidence })).action).toBe('already-notified');
});

test('kit prerequisites need observed failures, not merely a mention of the inputs', () => {
  const dir = fresh();
  expect(admit(dir, incident('first', { operatorEvidence: 'Verified KIT_UPGRADE_DIR, publication commit and worker grant; gateway timed out' })).action).toBe('queue');
  expect(admit(dir, incident('second', { operatorEvidence: 'The worker grant is missing' })).action).toBe('notify');
});

test('exports the four supported operator reasons', () => {
  expect(OPERATOR_REASONS).toEqual(['new-permission', 'spending', 'physical-action', 'unconfirmed-live-cleanup']);
});

test('unverified operator reasons count toward ordinary admission', () => {
  const dir = fresh();
  for (const run of ['a', 'b']) expect(admit(dir, incident(run)).action).toBe('queue');
  expect(admit(dir, incident('c', { operatorReason: 'permission' })).action).toBe('notify');
});

test('incomplete events and damaged counters are retained and never notify', () => {
  const dir = fresh();
  for (const event of [undefined, {}, incident(''), incident('a', { cause: '' })]) {
    expect(admit(dir, event)).toMatchObject({ action: 'queue', reason: 'incomplete event' });
  }
  expect(admit(dir, incident('a', { cause: '', issue: 42 })).action).toBe('queue');
  const path = join(dir, 'counters.json');
  const corrupt = '{broken';
  writeFileSync(path, corrupt);
  expect(admit(dir, incident('b', { operatorReason: 'permission', operatorEvidence: 'HTTP 403' })))
    .toMatchObject({ action: 'queue', reason: 'unreadable counter' });
  expect(readFileSync(path, 'utf8')).toBe(corrupt);
  writeFileSync(path, '{"cause:test/lane:dhcp-lease":{"runs":["x","x"],"notified":false}}');
  expect(admit(dir, incident('c'))).toMatchObject({ action: 'queue', reason: 'invalid counter' });
  const deferred = join(dir, 'deferred');
  const stored = readdirSync(deferred).map(file => JSON.parse(readFileSync(join(deferred, file), 'utf8')));
  expect(stored).toHaveLength(6);
  expect(stored).toContainEqual(expect.objectContaining({ event: expect.objectContaining({ runId: 'b' }) }));
});

test('twenty concurrent writers make one notification and two initial queues', async () => {
  const dir = fresh();
  const gate = new URL('./rca-gate.mjs', import.meta.url).href;
  const code = `import { admit } from ${JSON.stringify(gate)};
    console.log(admit(process.argv[1], { repo: 'test/lane', cause: 'dhcp-lease', issue: 42, runId: process.argv[2] }).action);`;
  const exec = promisify(execFile);
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) =>
    exec(process.execPath, ['--input-type=module', '-e', code, dir, `run-${i}`])));
  const actions = results.map(({ stdout }) => stdout.trim());
  expect(actions.filter(action => action === 'notify')).toHaveLength(1);
  expect(actions.filter(action => action === 'queue')).toHaveLength(2);
  expect(actions.filter(action => action === 'already-notified')).toHaveLength(17);
});

test('reopening retains prior runs and refuses to notify for their replays', () => {
  const dir = fresh();
  for (const run of ['a', 'b', 'c']) admit(dir, incident(run));
  markFixed(dir, incident('c'));
  expect(admit(dir, incident('c'))).toMatchObject({ action: 'queue', failures: 0 });
  expect(admit(dir, incident('d'))).toEqual({ action: 'queue', reason: 'below limit', failures: 1, runs: ['d'] });
  expect(admit(dir, incident('e')).action).toBe('queue');
  expect(admit(dir, incident('f')).action).toBe('notify');
  expect(JSON.parse(readFileSync(join(dir, 'counters.json'), 'utf8'))['cause:test/lane:dhcp-lease'])
    .toMatchObject({ allRuns: ['a', 'b', 'c', 'd', 'e', 'f'], cycleRuns: ['d', 'e', 'f'] });
});

test('a fix on another issue resets all counters sharing the notice', () => {
  const dir = fresh();
  const starts: string[] = [];
  const admitIssue = (issue: number, runId: string) => admit(dir, incident(runId, { issue }), {
    deliver(action) {
      if (action === 'notify') {
        starts.push(runId);
        return join(dir, runId);
      }
    },
  });

  expect([1, 2, 3].map(issue => admitIssue(issue, `r${issue}`).action)).toEqual(['queue', 'queue', 'notify']);
  expect(starts).toEqual(['r3']);
  expect(admitIssue(7, 'linked').action).toBe('already-notified');
  const fix = incident('fixed', { issue: 4 });
  markFixed(dir, fix);
  const counters = JSON.parse(readFileSync(join(dir, 'counters.json'), 'utf8'));
  for (const issue of [3, 7]) {
    const counter = counters[`issue:test/lane#${issue}`];
    expect(counter).toMatchObject({ cycleRuns: [], notified: false });
    expect(counter).not.toHaveProperty('noticeState');
  }
  expect(admitIssue(3, 'r3')).toMatchObject({ action: 'queue', failures: 0 });
  expect(admitIssue(3, 'recurrence')).toMatchObject({ action: 'queue', failures: 1 });
  markFixed(dir, fix);
  expect(admitIssue(5, 'r5')).toMatchObject({ action: 'queue', failures: 2 });
  expect(admitIssue(6, 'r6')).toMatchObject({ action: 'notify', failures: 3 });
  expect(starts).toEqual(['r3', 'r6']);
});

test('attempt records require cause evidence, a change, and a replay result', () => {
  const record = { cause: { evidence: 'Step logs show the DHCP scope conflict' }, change: 'Use the configured scope', replay: 'Replay succeeded' };
  expect(validateAttemptRecord(record)).toEqual({ valid: true, errors: [] });
  for (const [key, value] of Object.entries({ cause: {}, change: '', replay: ' ' })) {
    expect(validateAttemptRecord({ ...record, [key]: value })).toEqual({ valid: false, errors: [expect.any(String)] });
  }
  expect(validateAttemptRecord(undefined).errors).toHaveLength(3);
});

test('notify CLI gates RCA before invoking T3 and preserves other notifications', () => {
  const dir = fresh();
  const bin = join(dir, 't3');
  const calls = join(dir, 'calls');
  writeFileSync(calls, '');
  writeFileSync(bin, '#!/bin/sh\ncat >/dev/null\nprintf "%s %s\\n" "$1" "$2" >> "$CALLS"\n', { mode: 0o700 });
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const env = { ...process.env, T3_BIN: bin, CALLS: calls, RCA_GATE_DIR: join(dir, 'gate') };
  const notify = (input: string, flags: string[] = []) => {
    const attempt = JSON.stringify({ cause: { evidence: 'Offline log records a rejected DHCP lease' },
      change: 'Checked the network scope', replay: 'The original validation failed' });
    const result = spawnSync(process.execPath, [cli, 'notify', '--required', '--project', dir, '--title', 'Canary',
      '--attempt-record', attempt, ...flags],
      { env, input, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    return result;
  };
  const callCount = () => readFileSync(calls, 'utf8').split('\n').filter(Boolean).length;
  for (let n = 1; n <= 4; n++) {
    const result = notify(`[dag-rca]\ndag: sample\nrepo: test/lane\nrun_id: run-${n}\nissue: 42\ncause_key: dhcp-lease\n`);
    expect(callCount()).toBe(n < 3 ? 0 : 1);
    if (n !== 3) expect(result.stderr).toContain('suppressed [dag-rca]');
  }
  notify('[dag-rca]\nrepo: body/ignored\nrun_id: body-run\noperator_reason: permission\noperator_evidence: HTTP 403\n',
    ['--repo', 'test/flags', '--run-id', 'flags-run', '--issue', '42', '--cause', 'flags-cause', '--gate-dir', join(dir, 'flag-gate')]);
  expect(callCount()).toBe(2);
  expect(readFileSync(join(dir, 'flag-gate', 'counters.json'), 'utf8')).toContain('flags-run');
  notify('Experiment verdict: PASS');
  expect(callCount()).toBe(3);
  notify('[dag-rca-agent]\nAutomated credential enrollment');
  expect(callCount()).toBe(3);
  for (let n = 1; n <= 3; n++) {
    const result = notify(`[dag-rca-agent]\ndag: sample\nrepo: test/lane\nrun_id: enroll-${n}\nissue: 43\ncause_key: enrollment\noperator_reason: credential-enrollment\noperator_evidence: HTTP 403\n`);
    expect(callCount() - 3).toBe(n === 3 ? 1 : 0);
    if (n !== 3) expect(result.stderr).toContain('suppressed [dag-rca-agent]');
  }
});

test.each([
  { failure: 'connection refused', status: 75 },
  { failure: 'ENOENT', status: 69 },
  { failure: 'SIGKILL', status: 69 },
])('the third failure retries its T3 start after $failure', ({ failure, status }) => {
  const dir = fresh();
  const bin = join(dir, 't3');
  const calls = join(dir, 'calls');
  const gate = join(dir, 'gate');
  const stateFile = join(dir, 'thread');
  const receipt = join(dir, 'start-attempted');
  writeFileSync(calls, '');
  writeFileSync(bin, `#!/bin/sh
cat >/dev/null
if [ "$2" = send ]; then
  printf '%s %s %s\\n' "$1" "$2" "$3" >> "$CALLS"
  exit 0
fi
printf '%s %s\\n' "$1" "$2" >> "$CALLS"
case "$T3_FAILURE" in
  'connection refused') echo 'connection refused' >&2; exit 75 ;;
  SIGKILL) kill -KILL "$$" ;;
esac
printf '%s\\n' '{"threadId":"thread-after-recovery"}'
`, { mode: 0o700 });
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const attempt = JSON.stringify({ cause: { evidence: 'Offline log records a rejected DHCP lease' },
    change: 'Checked the network scope', replay: 'The original validation failed' });
  const notify = (runId: string, t3Failure = '') => spawnSync(process.execPath, [
    cli, 'notify', '--required', '--project', dir, '--title', 'Canary', '--attempt-record', attempt,
    '--gate-dir', gate, '--state-file', stateFile, '--untracked-start-file', receipt,
  ], {
    env: { ...process.env, T3_BIN: t3Failure === 'ENOENT' ? join(dir, 'missing-t3') : bin,
      CALLS: calls, T3_FAILURE: t3Failure },
    input: `[dag-rca]\ndag: sample\nrepo: test/lane\nrun_id: ${runId}\nissue: 42\ncause_key: dhcp-lease\n`,
    encoding: 'utf8',
  });
  const t3Calls = () => readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean);
  for (const runId of ['r1', 'r2']) expect(notify(runId).status).toBe(0);
  expect(t3Calls()).toEqual([]);

  const failed = notify('r3', failure);
  expect(failed.status).toBe(status);
  expect(failed.stderr).toContain(failure);
  const counters = JSON.parse(readFileSync(join(gate, 'counters.json'), 'utf8'));
  for (const key of ['cause:test/lane:dhcp-lease', 'issue:test/lane#42']) {
    expect(counters[key]).toMatchObject({ notified: false, pendingRun: 'r3' });
  }
  const failedCalls = failure === 'ENOENT' ? [] : ['thread start'];
  expect(t3Calls()).toEqual(failedCalls);

  const recovered = notify('r3');
  expect(recovered.status, recovered.stderr).toBe(0);
  expect(t3Calls()).toEqual([...failedCalls, 'thread start']);
  expect(readFileSync(stateFile, 'utf8').split('\n')[0]).toBe('thread-after-recovery');
  for (const [index, runId] of ['r4', 'r5'].entries()) {
    const updated = notify(runId);
    expect(updated.status, updated.stderr).toBe(0);
    expect(t3Calls()).toEqual([...failedCalls, 'thread start',
      ...Array(index + 1).fill('thread send thread-after-recovery')]);
  }
});

test('lane audit reports direct failure notice paths and accepts gated and PASS notices', () => {
  const dir = fresh();
  const dagu = join(dir, '.dagu');
  mkdirSync(dagu);
  writeFileSync(join(dagu, 'lane.yaml'), 'steps:\n  - run: t3 thread start --title "Rejected experiment"\n  - command: [t3, thread, start, "Failure"]\n');
  writeFileSync(join(dagu, 'report.sh'), '#!/bin/sh\nbash "$DAGU_DIR/t3-notify.sh" "Infrastructure failure"\n');
  writeFileSync(join(dagu, 'deliver.sh'), 'bash "$DAGU_DIR/delivery.sh" notify "Inconclusive verdict"\n');
  writeFileSync(join(dagu, 'pass.sh'), 'echo "Experiment verdict: PASS" |\n  bash "$DAGU_DIR/t3-notify.sh"\n');
  writeFileSync(join(dagu, 'safe.sh'), 'echo "[dag-rca]" | workflow-kit notify --title "RCA failure"\n');
  writeFileSync(join(dagu, 'unsafe.sh'), 'workflow-kit notify --title "RCA failure"\n');
  const result = auditLaneNotices(dir);
  expect(result.ok).toBe(false);
  expect(result.violations.map(({ file, line }) => [file, line])).toEqual([
    ['.dagu/deliver.sh', 1], ['.dagu/lane.yaml', 2], ['.dagu/lane.yaml', 3], ['.dagu/report.sh', 2], ['.dagu/unsafe.sh', 1],
  ]);
  for (const name of ['deliver.sh', 'lane.yaml', 'report.sh', 'unsafe.sh']) rmSync(join(dagu, name));
  expect(auditLaneNotices(dir)).toEqual({ ok: true, violations: [] });
});

test.each(['packages/workflow-kit/lib', '.dagu/vendor/workflow-kit/lib'])(
  'audits both RCA labels and rejects direct starts in %s/notify.mjs', location => {
    const dir = fresh();
    const folder = join(dir, location);
    const path = join(folder, 'notify.mjs');
    mkdirSync(folder, { recursive: true });
    const safe = readFileSync(new URL('./notify.mjs', import.meta.url), 'utf8');
    writeFileSync(path, safe);
    expect(auditLaneNotices(dir)).toEqual({ ok: true, violations: [] });

    const legacy = safe.replace(" || noticeLabel === '[dag-rca-agent]'", '');
    writeFileSync(path, legacy);
    expect(auditLaneNotices(dir)).toMatchObject({ ok: false, violations: [{ file: `${location}/notify.mjs` }] });

    writeFileSync(path, safe + "\nif (message.includes('[dag-rca-agent]')) run(t3, ['thread', 'start']);\n");
    expect(auditLaneNotices(dir)).toMatchObject({ ok: false, violations: [{ file: `${location}/notify.mjs` }] });
  },
);

test('the factory skill links to the canonical RCA procedure', () => {
  const factorySkill = readFileSync(new URL('../../../.agents/skills/dagu-factory/SKILL.md', import.meta.url), 'utf8');
  expect(factorySkill).toContain('[DAG failure RCA skill](../dag-rca/SKILL.md)');
  expect(factorySkill).not.toMatch(/If `\[dag-rca\]` files a root-cause issue/i);
});

test('an uncertain start reserves the notice for the same run before another run is admitted', () => {
  const dir = fresh();
  for (const run of ['one', 'two']) admit(dir, incident(run));
  expect(() => admit(dir, incident('three'), { deliver() { throw Error('transport lost the start response'); } }))
    .toThrow('transport lost');
  expect(admit(dir, incident('four'))).toMatchObject({ action: 'queue', reason: 'notice delivery pending' });
  expect(admit(dir, incident('three'))).toMatchObject({ action: 'notify' });
  expect(admit(dir, incident('five'))).toMatchObject({ action: 'already-notified' });
});
