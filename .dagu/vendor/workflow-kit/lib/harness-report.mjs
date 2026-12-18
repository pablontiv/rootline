import { appendFileSync, closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { atomicWrite, directory, EXIT, finalLine, identifier, locked, options, positive, requireThat, text } from './runtime.mjs';
import { unsafeText } from './experiment-report.mjs';

export function parseBlock(output) {
  const verdict = finalLine(output);
  if (!/^\s*VERDICT:\s*BLOCKED/i.test(verdict)) return;
  const match = /^VERDICT: BLOCKED (env|tool|task): (\S.*)$/u.exec(verdict);
  requireThat(match && [...match[2]].length <= 500 && !unsafeText(match[2]),
    'Malformed BLOCKED verdict: expected env, tool, or task and one public-safe reason of at most 500 characters', EXIT.malformed);
  return { kind: match[1], summary: match[2] };
}

export function recordHarnessBlock({ state, runState, runId, dag, issue, step, artifact }) {
  const fd = openSync(artifact, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let block;
  try {
    requireThat(fstatSync(fd).isFile(), 'Expected a regular response artifact');
    block = parseBlock(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
  if (!block) return EXIT.pass;
  state = resolve(state);
  runState = resolve(runState);
  directory(state);
  directory(runState);
  const record = { ts: new Date().toISOString(), run_id: runId, dag, issue, step, ...block, artifact };
  const line = `${JSON.stringify(record)}\n`;
  const log = join(state, 'harness-reports.jsonl');
  locked(`${log}.lock`, () => {
    const fd = openSync(log, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      requireThat(stat.isFile() && stat.nlink === 1, 'Expected a single-link harness report log');
      appendFileSync(fd, line);
    } finally { closeSync(fd); }
    atomicWrite(join(runState, 'harness-block.json'), line);
  });
  // A task block is recorded for lane policy; unlike an environment/tool
  // block it is not an infrastructure error and must not charge an attempt.
  return block.kind === 'task' ? EXIT.pass : EXIT.unavailable;
}

export function harnessReport(args) {
  const { values } = options(args, { state: { type: 'string' }, 'run-state': { type: 'string' },
    'run-id': { type: 'string' }, dag: { type: 'string' }, issue: { type: 'string' }, step: { type: 'string' }, artifact: { type: 'string' } });
  const { state, 'run-state': runState, 'run-id': runId, dag, issue, step, artifact } = values;
  requireThat([state, runState, runId, dag, issue, step, artifact].every(text) && identifier.test(runId) &&
    positive.test(issue) && Number.isSafeInteger(Number(issue)),
  'harness-report --state DIR --run-state DIR --run-id ID --dag NAME --issue NUM --step NAME --artifact FILE');
  return recordHarnessBlock({ state, runState, runId, dag, issue: Number(issue), step, artifact });
}
