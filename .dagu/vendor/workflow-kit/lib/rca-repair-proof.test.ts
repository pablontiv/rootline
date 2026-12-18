import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const factory = fileURLToPath(new URL('../../factory/dags/', import.meta.url));
const hasDagu = spawnSync('dagu', ['version'], { stdio: 'ignore' }).error?.code !== 'ENOENT';
const verdict = { classification: 'issue-local', summary: 'Retained check failed', root_cause: 'The observed check rejected the input', change: 'Inspected the failing step output',
  replay: 'The retained check output records the rejection',
  recurrence: false, owner_repo: 'fixture/lane', cause_key: 'fixture.failure', task_reason: null,
  ticket_title: '', ticket_body: '', confidence: 1 };

let root: string, dags: string, lane: string, queue: string, env: NodeJS.ProcessEnv;

function file(path: string, contents: string, mode?: number) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, { mode });
}
const read = (path: string) => readFileSync(path, 'utf8');
const json = (path: string) => JSON.parse(read(path));
const causes = () => readdirSync(queue).filter(name => /^cause-.*\.json$/.test(name)).map(name => json(join(queue, name)));
const notices = () => read(join(root, 't3-calls')).trim().split('\n').filter(Boolean);

function run(program: string, args: string[], cwd = root, extra = {}) {
  const result = spawnSync(program, args, { cwd, env: { ...env, ...extra }, encoding: 'utf8' });
  if (result.error) throw result.error;
  return result;
}
function ok(result: ReturnType<typeof run>) {
  expect(result.status, [result.stderr, result.stdout].join('\n')).toBe(0);
  return result.stdout.trim();
}
const git = (cwd: string, ...args: string[]) => ok(run('git', args, cwd));
const dagu = (...args: string[]) => run('dagu', ['--context', 'local', ...args], dags);

function incident(runId: string, issue = '42', detail = 'The lane log records a failed check', dag = 'lane') {
  const work = join(root, 'work', runId);
  mkdirSync(work, { recursive: true });
  file(join(lane, '.dagu/state/runs', runId, 'rca-infrastructure.json'), JSON.stringify({
    dag, runId, issue: issue || undefined, stage: 'reproduce', detail,
  }));
  const params = { LANE: dag === 'dag-rca-canary' ? 'a4s' : 'lane', DAG: dag, RUN_ID: runId, ISSUE: issue, KIND: 'infrastructure' };
  const command = (name: string) => run(process.execPath, [cli, 'rca', name, '--work', work], dags, params);
  const diagnose = (fields = {}) => file(join(work, 'verdict.json'), JSON.stringify({ ...verdict, ...fields }));
  const apply = () => {
    const { route } = JSON.parse(ok(command('plan')));
    ok(command(route.replaceAll('_', '-')));
    return route;
  };
  return { work, params, command, diagnose, apply };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rca-repair-proof-'));
  const home = join(root, 'home');
  dags = join(home, 'dags');
  lane = join(root, 'lane');
  queue = join(dags, '.dag-rca');
  env = { HOME: home, PATH: `${join(root, 'bin')}:${process.env.PATH}`, DAGU_HOME: home, DAGU_DAGS_DIR: dags,
    T3_BIN: join(root, 'bin/t3'), PROOF_ROOT: root, PROOF_CLI: cli, GIT_AUTHOR_NAME: 'RCA fixture',
    GIT_AUTHOR_EMAIL: 'rca@example.test', GIT_COMMITTER_NAME: 'RCA fixture', GIT_COMMITTER_EMAIL: 'rca@example.test' };
  const laneFile = join(lane, '.dagu/lane.yaml');
  file(laneFile, `steps:\n  - id: reproduce\n    run: bash "${lane}/.dagu/gate.sh"\n`);
  file(join(lane, '.dagu/gate.sh'), 'exit 0\n');
  file(join(lane, '.dagu/lane.env'), `LANE_NAME=lane\nREPO_ROOT=${lane}\nGH_REPO=fixture/lane\n`);
  mkdirSync(dags, { recursive: true });
  symlinkSync(laneFile, join(dags, 'lane.yaml'));
  symlinkSync(join(factory, 'dag-rca.yaml'), join(dags, 'dag-rca.yaml'));
  file(join(root, 't3-calls'), '');
  file(join(root, 'gh-calls'), '');
  file(join(root, 'bin/t3'), `#!/usr/bin/env bash
set -euo pipefail
cat > /dev/null
echo "$*" >> "$(dirname "$0")/../t3-calls"
if [[ "$1 $2" == 'thread start' ]]; then echo '{"threadId":"proof-thread"}'; fi
`, 0o755);
  file(join(root, 'bin/gh'), `#!/usr/bin/env bash
set -euo pipefail
proof=$(cd "$(dirname "$0")/.." && pwd)
echo "$*" >> "$proof/gh-calls"
case "$1:$2" in
  issue:view)
    labels='[]'
    if [[ -f "$proof/blocked-$3" ]]; then labels='[{"name":"blocked"}]'; fi
    printf '{"number":%s,"title":"Fixture","body":"","state":"OPEN","url":"https://github.com/fixture/lane/issues/%s","labels":%s}\n' "$3" "$3" "$labels"
    ;;
  issue:edit)
    [[ "$3" =~ ^https://github.com/fixture/lane/issues/([0-9]+)$ && "$4" == --add-label=blocked ]]
    touch "$proof/blocked-\${BASH_REMATCH[1]}"
    ;;
  pr:list) echo '[]' ;;
  pr:create) cat > /dev/null; echo https://github.com/fixture/lane/pull/1 ;;
  pr:checks) ;;
  pr:merge)
    test "$5" = "$(git rev-parse HEAD)"
    landed=$(git -c user.name=Fixture -c user.email=rca@example.test commit-tree 'HEAD^{tree}' -p 'HEAD^' -m 'Squash fixture fix')
    git push origin "$landed:refs/heads/main" ":refs/heads/$(git branch --show-current)" >&2
    echo "$landed" > "$proof/landed"
    ;;
  pr:view)
    state=OPEN; landed=''
    if [[ -f "$proof/landed" ]]; then state=MERGED; landed=$(cat "$proof/landed"); fi
    printf '{"url":"https://github.com/fixture/lane/pull/1","state":"%s","headRefOid":"%s","baseRefName":"main","mergeCommit":{"oid":"%s"},"statusCheckRollup":[{"name":"CI","conclusion":"SUCCESS"}]}\n' "$state" "$(git rev-parse HEAD)" "$landed"
    ;;
  *) echo "Unexpected gh command: $*" >&2; exit 1 ;;
esac
`, 0o755);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const defects = [
  {
    name: 'DHCP scope for homeserver 737 and 738', issue: '738', key: 'experiment.dhcp-scope',
    file: 'review.sh', bad: '[ "$1" = pass ] && [ "$3" = verified ]\n',
    good: '[ "$1" = pass ] && { [ "$2" = incidental ] || [ "$3" = verified ]; }\n',
    check: `bash review.sh pass incidental unknown
bash review.sh pass incidental pruned
if bash review.sh pass declared unknown; then exit 1; fi
bash review.sh pass declared verified
if bash review.sh fail incidental unknown; then exit 1; fi`,
    symptom: 'Functional checks passed but the reviewer rejected the incidental DHCP lease',
  },
  {
    name: 'broken lane shell configuration', issue: '43', key: 'delivery.shell-config',
    file: 'lane.conf', bad: 'DELIVERY_MODE=(\n', good: 'DELIVERY_MODE=enabled\n',
    check: 'source lane.conf; test "$DELIVERY_MODE" = enabled',
    symptom: 'The delivery helper cannot load lane.conf because the opening parenthesis is unclosed',
  },
  {
    name: 'failing code assertion', issue: '44', key: 'code.batch-count',
    file: 'batch.mjs', bad: 'export const batchCount = count => count - 1;\n',
    good: 'export const batchCount = count => count;\n',
    check: `node --input-type=module -e "import assert from 'node:assert/strict'; import { batchCount } from './batch.mjs'; assert.equal(batchCount(3), 3)"`,
    symptom: 'The batch assertion expected three jobs and received two',
  },
];

function seed(defect: typeof defects[number], alwaysPass: boolean, attemptGate: false | 'pass' | 'reject' = false) {
  const remote = join(root, 'origin.git');
  git(root, 'init', '--bare', '--initial-branch=main', remote);
  git(lane, 'init', '--initial-branch=main');
  git(lane, 'remote', 'add', 'origin', remote);
  file(join(lane, defect.file), defect.bad);
  file(join(lane, 'replay.sh'), `set -eu\n${defect.check}\n`);
  if (attemptGate) {
    rmSync(join(lane, '.dagu/gate.sh'));
    file(join(lane, '.gitignore'), '/.installed\n');
    file(join(lane, '.dagu/attempt-step.sh'), `node "$DAGU_DIR/vendor/workflow-kit/cli.mjs" attempt "$@"\n`);
    const pin = `a4s@${'1'.repeat(40)}`;
    const laneEnv = join(lane, '.dagu/lane.env');
    file(laneEnv, `${read(laneEnv)}KIT_VERSION=${pin}\n`);
    const vendor = '.dagu/vendor/workflow-kit';
    const entries = { VERSION: `${pin}\n`, 'cli.mjs': '// fixture\n', 'bin/pi': '#!/bin/bash\n' };
    file(join(lane, vendor, 'SHA256SUMS'), Object.entries(entries).map(([name, text]) => {
      file(join(lane, vendor, name), text, name === 'bin/pi' ? 0o755 : undefined);
      return `${createHash('sha256').update(text).digest('hex')}  ${vendor}/${name}\n`;
    }).join(''));
    file(join(lane, '.dagu/hooks/install.sh'), `set -eu\ntest "$HOOK_PHASE" = install\ntouch .installed\n`);
    file(join(lane, '.dagu/hooks/gate-code.sh'), `set -eu
    test "$HOOK_PHASE" = gate
    test "$WORKTREE" = "$PWD" && test "$WORKTREE" != "$REPO_ROOT"
    test "$VALIDATED_BASE" = "$(git rev-parse HEAD^)"
    test "$CANDIDATE" = "$(git rev-parse HEAD)"
    test "$TOUCHES_CODE:$TOUCHES_DAGU" = true:false
    test -f .installed
    echo "lane gate checked $CANDIDATE"
    ${attemptGate === 'reject' ? 'exit 10' : 'bash replay.sh'}
`);
  } else {
    file(join(lane, '.dagu/gate.sh'), 'bash replay.sh\n');
  }
  file(join(lane, '.dagu/lane.yaml'), `steps:
  - id: reproduce
    run: |
      cd "${lane}"
      if bash replay.sh; then exit 0; fi
      echo '${defect.symptom}' >&2
      exit 1
${attemptGate ? `  - id: attempt
    depends: [reproduce]
    action: dag.run
    with: {dag: lane-attempt}
---
name: lane-attempt
steps:
  - id: gate
    run: bash "$DAGU_DIR/attempt-step.sh" gate
` : ''}`);
  git(lane, 'add', '.');
  git(lane, 'commit', '-m', 'Seed observed defect');
  git(lane, 'push', 'origin', 'main');
  const base = git(lane, 'rev-parse', 'HEAD');
  file(join(root, 'repair.json'), JSON.stringify({ ...defect, base, alwaysPass, verdict }));
  file(join(root, 'bin/pi'), `#!/usr/bin/env node
const fs = require('node:fs');
const {execFileSync} = require('node:child_process');
const {join} = require('node:path');
const assert = require('node:assert/strict');
const config = JSON.parse(fs.readFileSync(join(__dirname, '../repair.json')));
const work = process.cwd();
const read = name => fs.readFileSync(join(work, name), 'utf8');
const git = (cwd, ...args) => execFileSync('git', args, {cwd, encoding:'utf8'}).trim();
const checkout = join(work, 'checkout');
if (fs.existsSync(join(work, 'qa-input.txt'))) {
  const head = git(checkout, 'rev-parse', 'HEAD');
  assert.equal(JSON.parse(read('plan.json')).verdict.cause_key, config.key);
  assert.ok(read('qa-input.txt').includes('Commit: ' + head));
  assert.ok(read('qa-input.txt').includes('+++ b/' + config.file));
  assert.equal(fs.readFileSync(join(checkout, config.file), 'utf8'), config.good);
  const gate = JSON.parse(read('gate-result.json'));
  assert.equal(gate.head, head);
  assert.equal(gate.passed, true);
  assert.ok(read('gate.log').includes('Commit: ' + head));
  if (gate.gate === 'workflow-kit attempt gate') {
    if (config.file.startsWith('.dagu/')) {
      assert.ok(read('gate.log').includes('==> dagu validate .dagu/lane.yaml'));
      assert.ok(!read('gate.log').includes('gate-code: exit'));
    } else {
      assert.ok(read('gate.log').includes('lane gate checked ' + head));
    }
  }
  console.log('APPROVE ' + head);
} else {
  const evidence = JSON.parse(read('evidence.json'));
  assert.ok(evidence.excerpts.join(' ').includes(config.symptom));
  execFileSync(process.execPath, [evidence.workflowKitCli, 'rca', 'checkout', '--work', work]);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), config.base);
  assert.equal(fs.readFileSync(join(checkout, config.file), 'utf8'), config.bad);
  git(checkout, 'switch', '-c', 'rca-repair');
  fs.writeFileSync(join(checkout, config.file), config.good);
  git(checkout, 'add', config.file);
  git(checkout, '-c', 'user.name=Fixture', '-c', 'user.email=rca@example.test', 'commit', '-m', 'Repair diagnosed defect');
  assert.ok(process.argv.some(arg => arg.includes('Never create or modify verdict.json. Return the verdict only as your final')));
  // Reproduce the old artifact collision: Dagu's redirected stdout overwrote
  // only the prefix of this longer agent-written file.
  fs.writeFileSync(join(work, 'verdict.json'), JSON.stringify({draft: 'x'.repeat(4096)}));
  console.error('Synthetic analyze diagnostic (stderr only)');
  console.log(JSON.stringify({...config.verdict, classification:'systemic-pipeline',
    root_cause:config.symptom, cause_key:config.key, fix_applied:true, fix_branch:'rca-repair',
    change:'Committed a repair to ' + config.file, replay:'The original run recorded: ' + config.symptom,
    verify_cmd:config.alwaysPass ? 'true' : 'bash replay.sh'}));
}
`, 0o755);
  return { base, remote };
}

function repair(defect: typeof defects[number], alwaysPass = false, attemptGate: false | 'pass' | 'reject' = false) {
  const { base, remote } = seed(defect, alwaysPass, attemptGate);
  const original = incident('broken', defect.issue, defect.symptom);
  expect(dagu('start', 'lane', '--run-id', 'broken').status).not.toBe(0);
  const result = dagu('start', 'dag-rca', '--', ...Object.entries(original.params).map(([key, value]) => `${key}=${value}`));
  return { base, remote, result };
}

test.runIf(hasDagu).each(defects)('the real RCA DAG repairs $name with base, fix, and merge replays', defect => {
  const { base, remote, result } = repair(defect);
  ok(result);
  const landed = git(remote, 'rev-parse', 'main');
  const [record] = causes();
  expect(record).toMatchObject({ cause: defect.key, status: 'fixed', verifiedAt: expect.any(String),
    attempts: [{ runId: 'broken', verified: true, fixCommit: landed, check: { cause: { evidence: expect.stringContaining(defect.symptom) } } }] });
  expect(record.attempts[0].check.replay).toMatch(new RegExp(`Base ${base} exited [1-9][0-9]*; approved fix [a-f0-9]+ passed; merged commit ${landed} passed`));
  expect(landed).not.toBe(base);
  expect(record.attempts[0].check.replay).not.toContain(`approved fix ${landed}`);
  expect(git(remote, 'show', `main:${defect.file}`) + '\n').toBe(defect.good);
  expect(git(lane, 'rev-parse', 'HEAD')).toBe(base);
  expect(read(join(root, 'gh-calls')).match(/pr (create|checks|merge)/g)).toEqual(['pr create', 'pr checks', 'pr merge']);
  expect(notices()).toEqual([]);

  if (defect.key === 'code.batch-count') {
    const returned = incident('returned', defect.issue, defect.symptom);
    expect(dagu('start', 'lane', '--run-id', 'returned').status).not.toBe(0);
    ok(returned.command('collect'));
    expect(json(join(returned.work, 'evidence.json')).knownCauses[0].status).toBe('fixed');
    returned.diagnose({ cause_key: defect.key, root_cause: defect.symptom });
    expect(returned.apply()).toBe('escalate_t3');
    expect(existsSync(join(root, `blocked-${defect.issue}`))).toBe(true);
    expect(causes()[0]).toMatchObject({ status: 'reopened', attempts: [{ verified: true }, { recurrence: true }] });
    expect(json(join(queue, 'gate/counters.json'))[`cause:fixture/lane:${defect.key}`])
      .toMatchObject({ allRuns: ['broken', 'returned'], cycleRuns: ['returned'], notified: false });
    expect(notices()).toEqual([]);

    // Reintroduce the same defect after the verified merge and let RCA repair it again.
    git(lane, 'pull', '--ff-only', 'origin', 'main');
    file(join(lane, defect.file), defect.bad);
    git(lane, 'add', defect.file);
    git(lane, 'commit', '-m', 'Reintroduce the batch count defect');
    git(lane, 'push', 'origin', 'main');
    const newBase = git(lane, 'rev-parse', 'HEAD');
    file(join(root, 'repair.json'), JSON.stringify({ ...defect, base: newBase, alwaysPass: false, verdict }));
    rmSync(join(root, 'landed'));
    const repeat = incident('repair-recurrence', defect.issue, defect.symptom);
    expect(dagu('start', 'lane', '--run-id', 'repair-recurrence').status).not.toBe(0);
    ok(dagu('start', 'dag-rca', '--', ...Object.entries(repeat.params).map(([key, value]) => `${key}=${value}`)));
    expect(causes()[0]).toMatchObject({ status: 'fixed',
      attempts: [{ verified: true }, { recurrence: true }, { verified: true, runId: 'repair-recurrence' }] });
    expect(git(remote, 'show', `main:${defect.file}`) + '\n').toBe(defect.good);
    expect(notices()).toEqual([]);
  }
});

test.runIf(hasDagu)('a homeserver-style attempt gate runs on the exact fix before QA and PR creation', () => {
  const { base, remote, result } = repair(defects[0], false, 'pass');
  ok(result); // The QA stub approves only if the lane gate result and log match HEAD.
  const [record] = causes();
  expect(record).toMatchObject({ status: 'fixed', attempts: [{ verified: true, fixCommit: git(remote, 'rev-parse', 'main') }] });
  expect(git(lane, 'rev-parse', 'HEAD')).toBe(base);
  expect(existsSync(join(lane, '.installed'))).toBe(false);
  expect(read(join(root, 'gh-calls'))).toContain('pr merge');
});

test.runIf(hasDagu)('an attempt gate routes a workflow-only fix through Dagu validation', () => {
  const defect = { ...defects[1], file: '.dagu/lane.conf', check: defects[1].check.replace('lane.conf', '.dagu/lane.conf') };
  const { remote, result } = repair(defect, false, 'pass');
  ok(result);
  expect(git(remote, 'show', `main:${defect.file}`) + '\n').toBe(defect.good);
});

test.runIf(hasDagu)('an attempt gate rejection stops before QA or PR creation', () => {
  const { base, remote, result } = repair(defects[0], false, 'reject');
  expect(result.status).not.toBe(0);
  expect(result.stdout + result.stderr).toContain('Code gate rejected the fix; see gate.log');
  expect(git(remote, 'rev-parse', 'main')).toBe(base);
  expect(git(remote, 'branch', '--list', 'rca-*')).toBe('');
  expect(read(join(root, 'gh-calls'))).not.toMatch(/pr (create|merge)/);
});

test('a lane without a gate reports a decision packet before analysis and spends no attempt', () => {
  rmSync(join(lane, '.dagu/gate.sh'));
  const item = incident('no-gate');
  expect(JSON.parse(ok(item.command('collect')))).toMatchObject({ analyze: 'no' });
  expect(JSON.parse(ok(item.command('plan')))).toEqual({ route: 'noop' });
  expect(json(join(item.work, 'plan.json')).reason).toContain('No resolvable delivery gate for fixture/lane');
  expect(read(join(item.work, 'decision-packet.txt'))).toContain('No resolvable delivery gate for fixture/lane');
  ok(item.command('fallback'));
  expect(causes()).toEqual([]);
  expect(existsSync(join(queue, 'gate/counters.json'))).toBe(false);
  expect(notices()).toEqual([]);
});

test.runIf(hasDagu)('an always-passing verification command refuses the fix before PR creation or push', () => {
  const { base, remote, result } = repair(defects[1], true);
  expect(result.status).not.toBe(0);
  expect(result.stdout + result.stderr).toContain('Verification replay must fail on the base commit');
  expect(git(remote, 'rev-parse', 'main')).toBe(base);
  expect(git(remote, 'branch', '--list', 'rca-*')).toBe('');
  expect(read(join(root, 'gh-calls'))).not.toMatch(/pr (create|merge)/);
  expect(notices()).toEqual([]);
});

test('missing, malformed and unsubstantiated diagnoses are deferred without spending an attempt', () => {
  const malformed = incident('malformed');
  const missing = incident('missing');
  const unsubstantiated = incident('unsubstantiated', '42', '');
  file(join(malformed.work, 'verdict.json'), '{}');
  unsubstantiated.diagnose();
  for (const item of [missing, malformed, unsubstantiated]) {
    ok(item.command('collect'));
    expect(item.command('plan').status).not.toBe(0);
    ok(item.command('fallback'));
  }
  expect(causes()).toEqual([]);
  expect(existsSync(join(queue, 'gate/counters.json'))).toBe(false);
  expect(readdirSync(join(queue, 'gate/deferred'))).toHaveLength(3);
  expect(notices()).toEqual([]);
});

test('three cause names on one issue open one thread and a later run updates that thread once', () => {
  for (const [index, name] of ['first', 'second', 'third', 'fourth'].entries()) {
    const item = incident(name);
    ok(item.command('collect'));
    item.diagnose({ classification: 'transient', cause_key: name });
    expect(item.apply()).toBe(index >= 2 ? 'escalate_t3' : 'requeue');
    expect(notices().filter(call => call.startsWith('thread start'))).toHaveLength(index < 2 ? 0 : 1);
    ok(item.command('fallback'));
  }
  expect(notices()).toHaveLength(2);
  expect(notices()[1]).toBe('thread send proof-thread -');
  expect(read(join(root, 'gh-calls')).match(/--add-label=blocked/g)).toEqual(['--add-label=blocked']);
});

test.each([
  ['new-permission', 'The endpoint returned HTTP 403 for a missing repo scope'],
  ['permission', 'The endpoint returned HTTP 403 for a missing repo scope'],
  ['spending', 'The provider reports an estimated charge of 25 USD'],
  ['physical-action', 'Press the power button on the device to resume'],
  ['unconfirmed-live-cleanup', 'Live PVE still lists VMID 42 after removal'],
  ['unconfirmed-hardware-cleanup', 'Live PVE still lists VMID 42 after removal'],
])('%s needs corroborating incident evidence to notify early', (reason, evidence) => {
  const first = incident('label');
  ok(first.command('collect'));
  first.diagnose({ task_reason: reason, root_cause: evidence });
  expect(first.apply()).toBe('escalate_t3');
  expect(read(join(first.work, 'decision-packet.txt'))).toContain('Decision Packet');
  expect(notices()).toEqual([]);
  const second = incident('verified', '42', evidence);
  ok(second.command('collect'));
  second.diagnose({ task_reason: reason });
  expect(second.apply()).toBe('escalate_t3');
  expect(notices()).toHaveLength(1);
});

test.each(['credential-change', 'physical-evidence'])('%s is rejected even with matching evidence', reason => {
  const item = incident('unsupported', '42', 'HTTP 403 missing repo scope; press the power button');
  ok(item.command('collect'));
  item.diagnose({ task_reason: reason });
  expect(item.command('plan').status).not.toBe(0);
  ok(item.command('fallback'));
  expect(notices()).toEqual([]);
});

test('a failed factory canary is a registered RCA origin without an issue', () => {
  const a4s = join(root, 'a4s');
  file(join(a4s, '.dagu/a4s.yaml'), 'steps: []\n');
  file(join(a4s, '.dagu/gate.sh'), 'exit 0\n');
  file(join(a4s, '.dagu/lane.env'), `LANE_NAME=a4s\nREPO_ROOT=${a4s}\nGH_REPO=fixture/a4s\n`);
  symlinkSync(join(a4s, '.dagu/a4s.yaml'), join(dags, 'a4s.yaml'));
  symlinkSync(join(factory, 'dag-rca-canary.yaml'), join(dags, 'dag-rca-canary.yaml'));
  const item = incident('failed-canary', '', '', 'dag-rca-canary');
  ok(item.command('collect'));
  expect(json(join(item.work, 'evidence.json'))).toMatchObject({
    repository: 'fixture/a4s', stage: 'verify_notice_limit', detail: 'The scheduled RCA notice canary failed',
  });
  item.diagnose({ owner_repo: 'fixture/a4s', cause_key: 'canary.notice-limit' });
  expect(item.apply()).toBe('escalate_t3');
  expect(notices()).toEqual([]);
});

test('an RCA enqueue outage counts distinct failures and reconciliation retries each durable handoff', () => {
  const stub = join(root, 'outage-dagu');
  file(stub, `#!/usr/bin/env bash
set -eu
test "$3 $4" = 'enqueue dag-rca'
printf '%s\n' "$6" >> "$PROOF_ROOT/enqueues"
test -f "$PROOF_ROOT/restored"
`, 0o755);
  for (const n of [1, 2, 3]) {
    const intake = `const {pathToFileURL} = await import('node:url');
const {enqueueRca} = await import(new URL('./lib/delivery.mjs', pathToFileURL(process.env.PROOF_CLI)));
const {join} = await import('node:path');
const root = join(process.env.PROOF_ROOT, 'lane');
const state = join(root, '.dagu/state');
const runId = 'outage-${n}';
enqueueRca({config:{name:'lane',repo:'fixture/lane',root}, state,
  dag:'lane', issue:'42', runId, runState:join(state,'runs',runId)},'infrastructure','Original failure retained','reproduce');`;
    ok(run(process.execPath, ['--input-type=module', '-e', intake], dags, { DAGU_BIN: stub }));
    expect(notices().filter(call => call.startsWith('thread start'))).toHaveLength(n === 3 ? 1 : 0);
  }
  const deferred = join(queue, 'gate/deferred');
  expect(readdirSync(deferred)).toHaveLength(3);
  expect(run(process.execPath, [cli, 'rca', 'reconcile'], dags, { DAGU_BIN: stub }).status).toBe(75);
  expect(readdirSync(deferred)).toHaveLength(3);
  file(join(root, 'enqueues'), '');
  file(join(root, 'restored'), '');
  ok(run(process.execPath, [cli, 'rca', 'reconcile'], dags, { DAGU_BIN: stub }));
  expect(readdirSync(deferred)).toHaveLength(0);
  for (const n of [1, 2, 3]) {
    expect(read(join(root, 'enqueues'))).toContain(`RUN_ID=outage-${n} ISSUE=42 KIND=infrastructure`);
    expect(json(join(lane, '.dagu/state/runs', `outage-${n}`, 'rca-infrastructure.json')).detail).toBe('Original failure retained');
  }
});

test('the required dagu gate rejects a lane direct notice script', () => {
  file(join(lane, '.dagu/alert.sh'), 't3 thread start "Delivery failure"\n');
  const result = run(process.execPath, [cli, 'dagu-gate', '--repo', lane, '--version', `a4s@${'1'.repeat(40)}`]);
  expect(result.status).toBe(10);
  expect(result.stderr).toContain('.dagu/alert.sh:1: Direct T3 notice may bypass');
});
