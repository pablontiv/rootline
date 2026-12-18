import { accessSync, constants, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { atomicWrite, directory, EXIT, KitError, locked, lstat, options, requireThat, run, text } from './runtime.mjs';
import { createHash } from 'node:crypto';
import { parseEnv } from 'node:util';
import { loadRouting, resolveRoute } from './routing.mjs';
import { admit, gateDir, recordDeferredIncident, validateAttemptRecord } from './rca-gate.mjs';

const counter = /^[1-9][0-9]{0,8}$/;
// The ID becomes a positional CLI argument on reuse, not an option.
const threadId = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;

function executableStat(path) {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return undefined;
    accessSync(path, constants.X_OK);
    return stat;
  } catch { return undefined; }
}

function t3Binary({ T3_BIN, PATH, HOME } = process.env) {
  if (T3_BIN) return T3_BIN;
  for (const dir of PATH?.split(delimiter) ?? []) {
    const candidate = resolve(dir, 't3');
    if (executableStat(candidate)) return candidate;
  }
  if (!HOME) return 't3';

  const cache = resolve(HOME, '.npm/_npx');
  let entries;
  try { entries = readdirSync(cache).sort(); } catch { return 't3'; }
  let newest = 't3';
  let newestMtime = -Infinity;
  for (const entry of entries) {
    const candidate = join(cache, entry, 'node_modules/.bin/t3');
    const stat = executableStat(candidate);
    if (stat && stat.mtimeMs > newestMtime) {
      newest = candidate;
      newestMtime = stat.mtimeMs;
    }
  }
  return newest;
}

function startedThread(stdout) {
  // T3 prints a JSON object (possibly pretty-printed), then may print notices.
  if (!stdout.trimStart().startsWith('{')) return;
  for (const end of stdout.matchAll(/\}[\t ]*\r?$/gm)) {
    let payload;
    try { payload = JSON.parse(stdout.slice(0, end.index + 1)); } catch { continue; }
    const id = payload?.threadId;
    return typeof id === 'string' && threadId.test(id) ? id : undefined;
  }
}

function stageNotice({ project, title, laneName, repo, dag, runId, issue, rcaLabel, notice, fallback }) {
  let scratch;
  try {
    const script = join(homedir(), '.agents/skills/handoff/scripts/handoff.mjs');
    accessSync(script, constants.R_OK);
    const lane = (laneName || repo?.split('/').at(-1) || basename(project)).toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'dagu';
    // Keep the brief to structured identifiers; arbitrary notice text may
    // mention transient paths and belongs in the attachment, not the brief.
    const label = value => /^[\w.-]+(?:\/[\w.-]+)?$/.test(value ?? '') ? value : 'unknown';
    const brief = [
      `# ${rcaLabel ? `${rcaLabel} ` : ''}Dagu notice`, '',
      'From: Dagu via workflow-kit',
      'Target: ops',
      'Result needed by source: no',
      'Approval: none',
      'Goal: Investigate the Dagu notice.',
      `State and evidence: Repo ${label(repo)}, DAG ${label(dag)}, run ${label(runId)}, issue #${label(issue)}.`,
      'Inputs: [Full notice](files/notice.txt).',
      `Plan: Read the full notice and verify its evidence.${rcaLabel ? ' Apply dag-rca.' : ''}`,
      'Limits: Investigate only; this notice does not authorize changes.',
      'Report: Summarize verified findings and any decision needed from the operator.', '',
    ].join('\n');
    const slug = `dagu-${createHash('sha256').update(JSON.stringify([project, title, brief, notice])).digest('hex')}`;
    scratch = mkdtempSync(join(realpathSync(tmpdir()), 'workflow-kit-notice-'));
    mkdirSync(join(scratch, 'files'));
    writeFileSync(join(scratch, 'HANDOFF.md'), brief);
    writeFileSync(join(scratch, 'files/notice.txt'), notice);
    const result = run(process.execPath, [script, 'stage', scratch, '--lane', lane, '--slug', slug],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = result.stdout.toString('utf8');
    if (result.status !== 0) {
      throw new Error(`stage exited ${result.status}: ${result.stderr.toString('utf8').trim() || stdout.trim() || 'no diagnostics'}`);
    }
    const line = stdout.replace(/\r?\n$/, '');
    requireThat(!/[\r\n]/.test(line) && /^Execute this handoff: \/.+\/HANDOFF\.md$/.test(line),
      'stage did not print a handoff line');
    return line;
  } catch (error) {
    console.error(`workflow-kit notify: could not stage handoff; using text notice (${error.message})`);
    return fallback;
  } finally {
    try { if (scratch) rmSync(scratch, { recursive: true, force: true }); }
    catch (error) { console.error(`workflow-kit notify: could not clean up handoff scratch (${error.message})`); }
  }
}

export function notify(args) {
  const { values } = options(args, { project: { type: 'string' }, title: { type: 'string' },
    'state-file': { type: 'string' }, 'untracked-start-file': { type: 'string' },
    lane: { type: 'string' }, required: { type: 'boolean' },
    'gate-dir': { type: 'string' }, cause: { type: 'string' }, 'run-id': { type: 'string' },
    dag: { type: 'string' }, issue: { type: 'string' }, repo: { type: 'string' }, 'operator-reason': { type: 'string' },
    'operator-evidence': { type: 'string' }, 'cause-repo': { type: 'string' }, 'attempt-record': { type: 'string' }, 'retry-incident': { type: 'string' } });
  const { project, title, required, 'state-file': stateArg, 'untracked-start-file': untrackedArg } = values;
  const cap = process.env.T3_NOTIFY_MAX_SENDS || '5';
  requireThat(text(project) && !project.startsWith('-') && text(title) && (stateArg === undefined || text(stateArg)),
    'notify --project DIR --title TITLE [--state-file PATH [--untracked-start-file PATH]] [--required] < message');
  requireThat(counter.test(cap), 'T3_NOTIFY_MAX_SENDS must be a positive integer of up to nine digits');
  let state = stateArg === undefined ? undefined : resolve(stateArg);
  let untracked = untrackedArg === undefined ? undefined : resolve(untrackedArg);
  requireThat(!untracked || (text(untrackedArg) && state && untracked !== state && untracked !== `${state}.lock`),
    '--untracked-start-file requires a separate --state-file');
  let message = readFileSync(0, 'utf8');
  requireThat(text(message), 'notify needs a nonempty message on stdin');
  const [noticeLabel] = message.trimStart().split(/\s/, 1);
  const rcaNotice = noticeLabel === '[dag-rca]' || noticeLabel === '[dag-rca-agent]';
  const t3 = t3Binary();
  const send = (command, body) => run(t3, command, { input: body, stdio: ['pipe', 'pipe', 'inherit'] });
  let event;
  function deliver() {
    let notice = message;
    const addContext = line => {
      notice = `${notice}\n\n${line}\n`;
      message = `${message.trimEnd()}\n\n${line}\n`;
    };
    const lane = values.lane ? parseEnv(readFileSync(values.lane, 'utf8')) : undefined;
    const routing = loadRouting(project, lane);
    const role = rcaNotice ? 'rca' : 'notify';
    const route = resolveRoute(routing, role, { parent: routing.env.ROUTING_PARENT_PROVIDER });
    if (rcaNotice) addContext(`RCA routing parent for Phase 2: ${route.instanceId}`);
    const routeKey = createHash('sha256').update(JSON.stringify([route.instanceId, route.model, Object.entries(route.options).sort()])).digest('hex');
    if (state) {
      if (untracked) {
        directory(dirname(untracked), { create: true });
        const receipt = lstat(untracked);
        requireThat(!receipt || receipt.isFile(), 'Expected a regular T3 untracked start file');
        if (receipt) return;
      }
      const stat = lstat(state);
      requireThat(!stat || stat.isFile(), 'Expected a regular T3 state file');
      if (stat) {
        const [id, count, previousRoute] = readFileSync(state, 'utf8').split(/\r?\n/).filter(text);
        if (threadId.test(id ?? '')) {
          // A state receipt for this notice means the start already succeeded.
          if (rcaNotice) return;
          if (previousRoute === routeKey && counter.test(count ?? '') && Number(count) < Number(cap) &&
              send(['thread', 'send', id, '-'], message).status === 0) {
            atomicWrite(state, `${id}\n${Number(count) + 1}\n${routeKey}\n`);
            console.log(id);
            return;
          }
          addContext(`Previous T3 thread: ${id}`);
        }
      }
    }
    const input = stageNotice({ project, title, laneName: routing.env.LANE_NAME,
      repo: event?.repo ?? values.repo ?? routing.env.GH_REPO,
      dag: event?.dag ?? values.dag ?? routing.env.LANE_NAME,
      runId: event?.runId ?? values['run-id'] ?? process.env.RUN_ID,
      issue: event?.issue ?? values.issue ?? process.env.ISSUE_NUM,
      rcaLabel: rcaNotice ? noticeLabel : undefined, notice, fallback: message });
    // Reserve the start across interruptions. A reported failure releases
    // the receipt so the same incident can try again.
    if (rcaNotice && untracked) atomicWrite(untracked, 'start attempted\n');
    let result;
    try {
      result = run(t3, ['thread', 'start', ...(state ? ['--json'] : []), '--title', title,
        '--provider', route.instanceId, '--model', route.model,
        ...Object.entries(route.options).flatMap(([key, value]) => ['--option', `${key}=${value}`]), project, '-'],
        { input, stdio: ['pipe', 'pipe', state ? 'pipe' : 'inherit'] });
    } catch (error) {
      if (rcaNotice && untracked) rmSync(untracked, { force: true });
      throw error;
    }
    if (rcaNotice && untracked && result.status !== 0) rmSync(untracked);
    if (result.stderr) process.stderr.write(result.stderr);
    if (state && result.status !== 0) {
      const diagnostics = `${result.stderr}\n${result.stdout}`;
      const unsupportedJson = /(?:unrecognized|unknown|unsupported|unexpected|invalid) (?:flag|option|argument)[^\r\n]*--json\b/i.test(diagnostics);
      requireThat(!unsupportedJson, 'T3 thread start requires a CLI supporting --json');
      requireThat(result.status !== EXIT.usage, 'Invalid T3 thread start arguments');
    }
    requireThat(result.status === 0, `T3 ${role} route unavailable (${route.instanceId}); pause and escalate to Pones`, EXIT.transient);
    if (!state) {
      process.stdout.write(result.stdout);
      return;
    }
    const stdout = result.stdout.toString('utf8');
    const id = startedThread(stdout);
    if (!id) {
      // The start succeeded remotely. Do not replace the issue's last known
      // thread or let this incident's fallback perform another start.
      const limit = 1024;
      console.error(`workflow-kit notify: T3 started a thread but returned no usable thread ID; stdout: ${JSON.stringify(stdout.slice(0, limit))}${stdout.length > limit ? ' (truncated)' : ''}`);
      if (untracked && !rcaNotice) atomicWrite(untracked, 'started\n');
      return;
    }
    atomicWrite(state, `${id}\n1\n${routeKey}\n`);
    console.log(id);
  }
  function deliverLocked() {
    if (!state) return deliver();
    directory(dirname(state), { create: true });
    return locked(`${state}.lock`, deliver);
  }

  try {
    if (!rcaNotice) return deliverLocked();
    const fields = new Map();
    for (const [, key, value] of message.matchAll(/^[\t ]*(repo|dag|run_id|issue|cause_key|operator_reason|operator_evidence):[\t ]*([^\r\n]*)/gm)) {
      if (!fields.has(key)) fields.set(key, value.trim());
    }
    const issue = values.issue ?? fields.get('issue');
    const dir = values['gate-dir'] || process.env.RCA_GATE_DIR || gateDir();
    event = {
      repo: values.repo ?? fields.get('repo'), causeRepo: values['cause-repo'], dag: fields.get('dag'),
      runId: values['run-id'] ?? fields.get('run_id'),
      issue: /^[1-9][0-9]*$/.test(issue ?? '') ? Number(issue) : undefined,
      cause: values.cause ?? fields.get('cause_key'),
      operatorReason: values['operator-reason'] ?? fields.get('operator_reason'),
      operatorEvidence: values['operator-evidence'] ?? fields.get('operator_evidence'),
      retry: values['retry-incident'] && JSON.parse(values['retry-incident']),
    };
    let attempt;
    try { attempt = JSON.parse(values['attempt-record'] ?? 'null'); } catch { /* Rejected below. */ }
    if (!state) {
      const key = createHash('sha256').update(JSON.stringify([event.repo, event.dag, event.runId])).digest('hex');
      state = join(dir, `thread-${key}`);
    }
    untracked ??= `${state}.start-attempted`;
    const decision = validateAttemptRecord(attempt).valid ? admit(dir, event, { deliver(action, existingState) {
      if (action === 'notify') {
        deliverLocked();
        return state;
      }
      const path = existingState ?? (stateArg && state);
      if (!path || !lstat(path)?.isFile()) return;
      const [id] = readFileSync(path, 'utf8').split(/\r?\n/);
      if (!threadId.test(id)) return;
      const update = message.split('\n').find(line => line.startsWith('Summary: ')) ?? title;
      requireThat(send(['thread', 'send', id, '-'],
        `RCA recurrence: ${event.dag} run ${event.runId}${event.issue ? `, issue #${event.issue}` : ''}.\n${update}\n`).status === 0,
      'Could not send RCA update to the existing thread', EXIT.transient);
    } }) : recordDeferredIncident(dir, event, 'missing or invalid checked attempt');
    if (decision.action !== 'notify') {
      console.error(`workflow-kit notify: suppressed ${noticeLabel} (${decision.action}: ${decision.reason ?? 'below limit'})`);
    }
  } catch (error) {
    if (required || (error instanceof KitError && error.status === EXIT.usage)) throw error;
    console.error(`workflow-kit notify (best effort): ${error.message}`);
  }
}
