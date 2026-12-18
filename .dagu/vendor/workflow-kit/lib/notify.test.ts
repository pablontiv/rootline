import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const scripts = fileURLToPath(new URL('../../../.agents/skills/handoff/scripts/', import.meta.url));
const attempt = JSON.stringify({ cause: { evidence: 'Rejected fixture lease' },
  change: 'Checked the scope', replay: 'Validation failed again' });
const metadata = ['--repo', 'owner/repo', '--dag', 'sample-experiment', '--run-id', 'sample-run', '--issue', '42'];
const notice = 'Experiment verdict: PASS\nLog excerpt: read /tmp/example.log\n\n';
let root: string;
let stageDir: string;
let store: string;
let calls: string;
let t3: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'notify-test-'));
  // The experiment's TMPDIR can sit below the delivery lane's .dagu/lane.env.
  mkdirSync(join(root, '.git'));
  stageDir = join(root, '.agents/skills/handoff/scripts');
  store = join(root, '.local/state/a4s/handoffs/open/repo');
  calls = join(root, 'calls');
  t3 = join(root, 't3.cjs');
  writeFileSync(t3, `#!${process.execPath}
const fs = require('node:fs');
const body = fs.readFileSync(0, 'utf8');
fs.appendFileSync(process.env.CALLS, JSON.stringify([process.argv[3], body]) + '\\n');
if (process.env.START_FAIL === 'yes') process.exit(75);
console.log(JSON.stringify({ threadId: 'stub-thread' }));
`, { mode: 0o700 });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function notify(input: string, flags = metadata, startFail = false) {
  return spawnSync(process.execPath, [cli, 'notify', '--required', '--project', root, '--title', 'Canary', ...flags], {
    env: { ...process.env, HOME: root, TMPDIR: root, T3_BIN: t3, CALLS: calls, START_FAIL: startFail ? 'yes' : 'no',
      T3_NOTIFY_MAX_SENDS: '5', RCA_GATE_DIR: join(root, 'gate') },
    input, encoding: 'utf8',
  });
}

const callsMade = (): [string, string][] => existsSync(calls)
  ? readFileSync(calls, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)) : [];

function stagedNotice(path: string) {
  expect(path).toMatch(/^Execute this handoff: \/[^\n]+\/HANDOFF\.md$/);
  const briefPath = path.slice('Execute this handoff: '.length);
  return { brief: readFileSync(briefPath, 'utf8'), attachment: readFileSync(join(dirname(briefPath), 'files/notice.txt'), 'utf8') };
}

test('stages a new notice, reuses it after a failed start, and sends plain text to the existing thread', () => {
  cpSync(scripts, stageDir, { recursive: true });
  const flags = [...metadata, '--state-file', join(root, 'thread')];
  expect(notify(notice, flags, true).status).toBe(75);
  const result = notify(notice, flags);
  expect(result.status, result.stderr).toBe(0);
  const [first, second] = callsMade();
  expect(callsMade()).toHaveLength(2);
  expect(first[0]).toBe('start');
  expect(second).toEqual(first);
  expect(readdirSync(store)).toHaveLength(1);
  const { brief, attachment } = stagedNotice(second[1]);
  for (const field of ['From', 'Target', 'Result needed by source', 'Approval', 'Goal', 'State and evidence', 'Inputs', 'Plan', 'Limits', 'Report']) {
    expect(brief).toMatch(new RegExp(`^${field}: .+`, 'm'));
  }
  expect(brief).toContain('\nTarget: ops\n');
  expect(brief).toContain('\nApproval: none\n');
  expect(brief).toContain('Repo owner/repo, DAG sample-experiment, run sample-run, issue #42.');
  expect(brief).toContain('[Full notice](files/notice.txt)');
  expect(brief).not.toContain('/tmp/');
  expect(attachment).toBe(notice);

  const update = 'Experiment verdict: PASS\nNew evidence\n';
  expect(notify(update, flags).status).toBe(0);
  expect(callsMade()).toEqual([first, second, ['send', update]]);
  expect(readdirSync(store)).toHaveLength(1);
});

test.each(['[dag-rca]', '[dag-rca-agent]'])('stages %s only after gate admission', label => {
  cpSync(scripts, stageDir, { recursive: true });
  const flags = ['--attempt-record', attempt];
  const incident = (n: number) => `${label}\ndag: sample\nrepo: owner/repo\nrun_id: run-${n}\nissue: 42\ncause_key: fixture\n${notice}`;
  for (const n of [1, 2]) {
    const result = notify(incident(n), flags);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain(`suppressed ${label}`);
    expect(callsMade()).toEqual([]);
    expect(existsSync(store)).toBe(false);
  }
  const result = notify(incident(3), flags);
  expect(result.status, result.stderr).toBe(0);
  expect(callsMade()).toHaveLength(1);
  const [[action, body]] = callsMade();
  expect(action).toBe('start');
  const { brief, attachment } = stagedNotice(body);
  expect(brief).toContain(label);
  expect(brief).toContain('Apply dag-rca.');
  expect(brief).toContain('Repo owner/repo, DAG sample, run run-3, issue #42.');
  expect(attachment.startsWith(incident(3))).toBe(true);
  expect(attachment).toContain('RCA routing parent for Phase 2:');
});

test.each([
  { kind: 'missing script', diagnostic: 'ENOENT' },
  { kind: 'stage failure', diagnostic: 'fixture staging error' },
])('starts once with the original text after $kind', ({ kind, diagnostic }) => {
  if (kind === 'stage failure') {
    mkdirSync(stageDir, { recursive: true });
    writeFileSync(join(stageDir, 'handoff.mjs'), 'console.error("fixture staging error"); process.exit(1);\n');
  }
  const result = notify(notice);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain('could not stage handoff');
  expect(result.stderr).toContain(diagnostic);
  expect(callsMade()).toEqual([['start', notice]]);
});
