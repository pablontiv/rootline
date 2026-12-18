import { createHash } from 'node:crypto';
import { writeFileSync, constants, closeSync, fstatSync, openSync, readSync, readdirSync, realpathSync, mkdtempSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { commentOnce, gh, issueClose, issueView, deferRcaOutage, notifyRcaOutage, notifyRun } from './delivery.mjs';
import { readReport, unsafeText } from './experiment-report.mjs';
import { issueShapeErrors } from './issue-shape.mjs';
import { requestRcaHygiene } from './issue-hygiene.mjs';
import { emit, json, loadLane, oid, readFile, readJson, writeJson } from './lane.mjs';
import { admit, gateDir, hasKitPrerequisiteEvidence, markFixed, OPERATOR_REASONS, operatorReason,
  previewNotice, recordDeferredIncident, validateAttemptRecord } from './rca-gate.mjs';
import { missingFixGate, resolveFixGate, runFixGate } from './rca-fix-gate.mjs';
import { atomicWrite, checked, directory, EXIT, identifier, locked, lstat, options, positive, repoSlug, requireThat, run, text } from './runtime.mjs';

const kinds = ['delivery_escalation', 'experiment_escalation', 'experiment_inconclusive', 'infrastructure'];
const classes = ['transient', 'systemic-pipeline', 'issue-local', 'rule-conflict', 'ambiguous', 'review-only'];
const taskReasons = ['criteria-conflict', 'credential-enrollment', 'design', 'rule-change', ...OPERATOR_REASONS];
const verdictKeys = ['classification', 'summary', 'root_cause', 'recurrence', 'owner_repo', 'cause_key', 'task_reason', 'ticket_title', 'ticket_body', 'confidence'];
const attemptKeys = ['change', 'replay'];
const optionalKeys = ['fix_applied', 'fix_branch', 'verify_cmd'];
const causeKey = /^[a-z0-9]+(?:[.:-][a-z0-9]+)*$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const markerPrefix = '<!-- dag-rca-cause:';
const issuePattern = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/([1-9][0-9]*)$/i;
const kitBin = fileURLToPath(new URL('../bin', import.meta.url));
const kitCli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const issueCreate = fileURLToPath(new URL('../../factory/src/issue-create.mjs', import.meta.url));
// Leave room for the run prefix and dependency marker. Validate the full body before filing.
const ticketBodyLimit = 2000;
const id = value => text(value) && identifier.test(value);
const maybe = (action, fallback = undefined) => { try { return action(); } catch { return fallback; } };
const safe = (value, limit) => typeof value === 'string' && value.length <= limit && !unsafeText(value);
const excerpt = value => (value ?? '').split(/\r?\n/).map(line => line.trim()).filter(line => text(line) && safe(line, 400)).slice(-6).join('\n');

const validTicketTitle = title => safe(title, 120) && !title.includes('\n');
const validTicketBody = body => safe(body, ticketBodyLimit);
const hasValidTicket = v => text(v.ticket_title) && validTicketTitle(v.ticket_title) &&
  text(v.ticket_body) && validTicketBody(v.ticket_body) && !/<!--|```/.test(v.ticket_body) && !issueShapeErrors(v.ticket_body).length;

export function parseVerdict(source) {
  // The contract is a flat object. Count literal top-level keys as well as
  // parsed ones so JSON.parse cannot silently accept duplicate keys.
  const v = maybe(() => JSON.parse(source));
  const keys = [...source.matchAll(/"(?:[^"\\]|\\.)*"\s*:?/gs)].filter(match => match[0].endsWith(':'));
  requireThat(v && typeof v === 'object' && !Array.isArray(v) && keys.length === Object.keys(v).length &&
    verdictKeys.filter(key => !['owner_repo', 'cause_key'].includes(key)).every(key => Object.hasOwn(v, key)) &&
    Object.keys(v).every(key => [...verdictKeys, ...attemptKeys, ...optionalKeys].includes(key)) &&
    (v.fix_applied === undefined || typeof v.fix_applied === 'boolean') &&
    (v.fix_branch == null || id(v.fix_branch)) &&
    (v.verify_cmd == null || (text(v.verify_cmd) && v.verify_cmd.length <= 4000)) &&
    classes.includes(v.classification) && text(v.summary) && safe(v.summary, 400) &&
    text(v.root_cause) && safe(v.root_cause, 1200) && typeof v.recurrence === 'boolean' &&
    (v.owner_repo == null || (typeof v.owner_repo === 'string' && repoSlug.test(v.owner_repo))) &&
    (v.cause_key == null || (safe(v.cause_key, 120) && causeKey.test(v.cause_key))) &&
    (v.task_reason === null || taskReasons.includes(operatorReason(v.task_reason))) &&
    validTicketTitle(v.ticket_title) && validTicketBody(v.ticket_body) &&
    Number.isFinite(v.confidence) && v.confidence >= 0 && v.confidence <= 1,
  'Invalid RCA verdict contract', EXIT.malformed);
  for (const key of attemptKeys) {
    requireThat(text(v[key]) && safe(v[key], 1200),
      `Invalid RCA verdict contract: ${key} must be a non-empty public-safe string of at most 1200 characters`, EXIT.malformed);
  }
  requireThat(v.classification !== 'systemic-pipeline' || (v.ticket_title === '' && v.ticket_body === '') || hasValidTicket(v),
    'Invalid RCA verdict contract: provide both a non-empty ticket_title and a shape-valid ticket_body, or leave both empty', EXIT.malformed);
  return v;
}

const escalate = reason => ({ route: 'escalate_t3', reason });
const failureLimit = 'Cause or issue reached the failure limit';

export function routeVerdict(e, v) {
  if (e.issue?.state === 'CLOSED') return { route: 'noop', reason: 'Affected issue is no longer open' };
  if (e.notice === 'already-notified') return escalate('Cause or issue already escalated; update the existing thread');
  if (hasKitPrerequisiteEvidence(e.operatorEvidence ?? observedEvidence(e))) {
    return escalate('Resolve the missing operator-staged workflow-kit prerequisites');
  }
  const reason = operatorReason(v?.task_reason);
  if (OPERATOR_REASONS.includes(reason) || ['design', 'rule-change'].includes(reason)) return escalate(reason);
  if (reason === 'credential-enrollment') {
    return e.notice === 'notify' ? escalate(failureLimit) :
      { route: 'requeue', reason: 'Retry existing credential enrollment through the lane' };
  }
  if (v?.classification === 'review-only') return { route: 'rereview_retained', reason: 'Review retained experiment evidence' };
  if (reason === 'criteria-conflict') return { route: 'issue_hygiene', reason: 'Adapt criteria without changing repository rules' };
  if (!e.fixGateUnavailable && (v?.fix_applied === true || (v?.classification === 'systemic-pipeline' && v.fix_branch))) {
    return { route: 'fix_pr', reason: 'Independently review, land and replay the fix' };
  }
  if (e.notice === 'notify') return escalate(failureLimit);
  if (v?.classification === 'systemic-pipeline' && v.owner_repo && v.cause_key && hasValidTicket(v) && !e.issue?.rootCause && e.hasIssue !== false) {
    return { route: 'file_issue', reason: 'Recurring or systemic defect' };
  }
  if (e.taskBlocked) return escalate('Resolve the task block before retrying');
  if (v?.classification !== 'transient') return escalate(e.fixGateUnavailable ?? 'Resolve the unverified or unfixed failure before retrying');
  return { route: 'requeue', reason: 'Retry the incident through its lane' };
}

function dagu(args) {
  const binary = [process.env.DAGU_BIN, process.env.DAGU_EXECUTABLE]
    .find(value => value && !/^\$\{[^}]+\}$/.test(value));
  return checked(binary ?? 'dagu', ['--context', 'local', ...args], EXIT.transient,
    { stdio: ['ignore', 'pipe', 'pipe'] });
}
function registration(dags, dag) {
  const files = ['yaml', 'yml'].map(ext => join(dags, `${dag}.${ext}`)).filter(path => lstat(path));
  requireThat(files.length === 1, 'DAG registration is missing or ambiguous');
  const registered = realpathSync(files[0]);
  requireThat(lstat(registered)?.isFile(), 'Expected a registered DAG file');
  return registered;
}
function load(dags, dag, lane) {
  const registered = registration(dags, dag);
  const factoryCanary = dag === 'dag-rca-canary' &&
    registered === fileURLToPath(new URL('../../factory/dags/dag-rca-canary.yaml', import.meta.url));
  const laneDir = dirname(factoryCanary ? registration(dags, 'a4s') : registered);
  const laneFile = join(laneDir, 'lane.env');
  if (!factoryCanary && (basename(laneDir) !== '.dagu' || !lstat(laneFile))) {
    requireThat(!lane || lane === dag, 'Unexpected lane for a DAG without lane.env');
    const root = git(dirname(registered), ['rev-parse', '--show-toplevel']);
    const remote = maybe(() => git(root, ['config', '--get', 'remote.origin.url']));
    const github = /^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(remote ?? '')?.[1];
    const base = maybe(() => git(root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']))?.replace(/^refs\/remotes\/origin\//, '') ||
      git(root, ['branch', '--show-current']) || 'main';
    const repo = github ?? `local/${basename(root).replace(/[^\w.-]/g, '-')}-${hash(root).slice(0, 8)}`;
    const state = join(dags, '.dag-rca', 'dags', dag);
    return { config: { name: dag, root, repo, base }, state, experimentState: state };
  }
  const raw = parseEnv(readFile(laneFile, 65536));
  requireThat(id(raw.LANE_NAME) && (!lane || lane === raw.LANE_NAME) && text(raw.REPO_ROOT) && isAbsolute(raw.REPO_ROOT) &&
    realpathSync(raw.REPO_ROOT) === dirname(laneDir) && text(raw.GH_REPO) && repoSlug.test(raw.GH_REPO), 'Registered lane identity does not match lane.env');
  const state = resolve(raw.REPO_ROOT, raw.STATE_DIR ?? '.dagu/state');
  return { config: { name: raw.LANE_NAME, root: raw.REPO_ROOT, repo: raw.GH_REPO, laneFile, base: raw.BASE ?? 'main' }, state,
    experimentState: resolve(raw.REPO_ROOT, raw.EXPERIMENT_STATE_DIR ?? join(state, 'experiment')) };
}

function history(dag, flags = []) {
  const result = json(dagu(['history', dag, '--from', '1970-01-01', '--format', 'json', ...flags]));
  requireThat(Array.isArray(result) && result.every(row => id(row?.dagRunId) &&
    (text(row.statusLabel) || text(row.status) || Number.isInteger(row.status))) &&
    new Set(result.map(row => row.dagRunId)).size === result.length, 'Malformed Dagu history');
  return result.map(row => ({ runId: row.dagRunId, status: row.statusLabel || row.status,
    startedAt: row.startedAt, finishedAt: row.finishedAt }));
}

function tail(path, limit = 65536) {
  requireThat(directory(dirname(path), { missing: true }), 'Missing log directory');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    requireThat(info.isFile() && info.nlink === 1, 'Expected a regular log file');
    const bytes = Buffer.alloc(Math.min(info.size, limit));
    const offset = info.size - bytes.length;
    const value = bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, offset)).toString('utf8');
    return offset ? value.slice(value.indexOf('\n') + 1) : value;
  } finally { closeSync(fd); }
}

// Dagu 2.28 persists NodeFailed=2 and NodeAborted=3, without statusLabel.
const failed = status => status === 2 || status === 3 || /^(failed|failure|error|aborted|cancelled)$/i.test(String(status));
const upstream = node => /^upstream (failed|aborted|skipped)$/i.test(node.error ?? '');
const failedNode = node => !upstream(node) && (failed(node.statusLabel || node.status) || text(node.error));
const stepName = node => node?.step?.id || node?.step?.name || node?.name;

function handoffStage(value, nodes) {
  if (!text(value) || value === 'unknown') return;
  const entries = [...value.trim().matchAll(/(?:^|\s)([\w-]+):(-?\d+)(?=\s|$)/g)];
  if (entries.length) {
    const nonzero = entries.filter(match => Number(match[2]) !== 0);
    return (nonzero.find(match => nodes.some(node => stepName(node) === match[1] && failedNode(node))) ?? nonzero[0])?.[1];
  }
  if (safe(value, 120) && !/[\r\n]/.test(value)) return value;
}

function attemptStatus(run, runId) {
  if (!directory(run, { missing: true })) return;
  const attempts = readdirSync(run, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^(a_\d{8}_\d{6}_\d{3}Z?_|attempt_)/.test(entry.name))
    .map(entry => entry.name).sort().reverse();
  const dir = attempts.length ? join(run, attempts[0]) : run;
  for (const name of ['status.jsonl', 'status.json']) {
    const content = maybe(() => tail(join(dir, name), 1024 * 1024));
    if (!content) continue;
    const status = maybe(() => JSON.parse(content)) ?? maybe(() => JSON.parse(content.trimEnd().split('\n').at(-1)));
    if (status?.dagRunId === runId && Array.isArray(status.nodes)) return status;
  }
}

// Read retained local snapshots without requiring the HTTP server. Skip unknown
// layouts rather than treating a missing log as evidence of non-recurrence.
function snapshot(store, dag, runId) {
  if (!store) return;
  const root = join(store, dag, 'dag-runs');
  if (!directory(root, { missing: true })) return;
  const matches = [];
  function visit(path, depth) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (/^dag-run_\d{8}_\d{6}Z?_/.test(entry.name) && entry.name.replace(/^dag-run_\d{8}_\d{6}Z?_/, '') === runId) matches.push(join(path, entry.name));
      else if (depth < 3 && /^\d{2,4}$/.test(entry.name)) visit(join(path, entry.name), depth + 1);
    }
  }
  visit(root, 0);
  if (matches.length !== 1) return;
  return { run: matches[0], status: attemptStatus(matches[0], runId) };
}

function cause(root, status, preferred, gaps, seen = new Set()) {
  const nodes = status?.nodes ?? [];
  const node = nodes.find(item => stepName(item) === preferred && failedNode(item)) ??
    nodes.find(failedNode) ?? nodes.find(item => stepName(item) === preferred);
  if (!node) return;
  // Dagu keeps all child runs under the root's sub/ directory, even for
  // repeated actions. Follow this node's references, not unrelated handlers.
  for (const child of [...(node.children ?? []), ...(node.childrenRepeated ?? [])].reverse()) {
    if (!id(child.dagRunId) || seen.has(child.dagRunId)) continue;
    seen.add(child.dagRunId);
    const childStatus = maybe(() => attemptStatus(join(root, 'sub', child.dagRunId), child.dagRunId));
    if (!childStatus) gaps.push(`child run ${child.dagRunId}: missing Dagu status`);
    else if (childStatus.nodes.some(failedNode)) {
      return cause(root, childStatus, undefined, gaps, seen) ?? { node, status };
    }
  }
  return { node, status };
}

function diagnostics(state, dag, runId, store, reportedStage = undefined, rejected = false) {
  const dir = join(state, 'runs', runId);
  const ledger = maybe(() => readJson(join(dir, 'attempt-ledger.json')));
  const outcome = ledger?.result?.outcome;
  rejected ||= ['exhausted', 'blocked'].includes(outcome);
  const report = maybe(() => readJson(join(dir, 'harness-block.json')));
  const active = id(ledger?.active) ? join(dir, 'attempts', ledger.active) : undefined;
  const saved = maybe(() => snapshot(store, dag, runId));
  const status = saved?.status;
  const gaps = [];
  if (!status) gaps.push('missing Dagu run status');
  const preferred = handoffStage(reportedStage, status?.nodes ?? []);
  const ledgerStage = handoffStage(ledger?.result?.stage, []);
  const causal = cause(saved?.run, status, preferred, gaps);
  const node = causal?.node;
  const nodeStage = handoffStage(stepName(node), []);
  // Preserve explicit named stages (e.g. CI deadline (124)). Old handoffs
  // contain an exit-code map; for a failed child use its actual causal step.
  const stage = preferred && preferred === reportedStage ? preferred :
    node && failedNode(node) ? nodeStage ?? preferred : preferred ?? ledgerStage ?? nodeStage;
  const sources = [['step stderr', node?.stderr], ['step stdout', node?.stdout], ['step log', node?.log]];
  if (causal && causal.status !== status) sources.push(['child run log', causal.status.log]);
  sources.push(['run log', status?.log]);
  const logs = sources.filter(([, path]) => text(path) && isAbsolute(path)).map(([label, path]) => {
    const value = maybe(() => tail(path));
    if (value === undefined) gaps.push(`missing ${label}`);
    return value;
  });
  const artifacts = ['diagnostics', 'gate.log', 'qa.log', 'ci.log', 'experiment.log'];
  const retained = ['experiment.json', 'report.md', 'offline.log', 'review/flags.txt', 'review/offline.txt', 'review/report.md'];
  const logFiles = new Map();
  const add = (label, path) => {
    if (text(path) && isAbsolute(path) && lstat(path) && !logFiles.has(path)) logFiles.set(path, { label, path });
  };
  for (const [label, path] of sources) add(label, path);
  for (const base of [active, dir].filter(Boolean)) {
    for (const name of [...artifacts, ...retained]) add(name, join(base, name));
    add('session directory', join(base, 'sessions'));
  }
  const sessions = join(state, 'pi', runId);
  add('session directory', sessions);
  for (const session of maybe(() => readdirSync(sessions)) ?? []) {
    add(`session ${session}`, join(sessions, session));
    add(`session ${session} report`, join(sessions, session, 'report.md'));
  }
  const seen = new Set([runId]);
  function steps(record, prefix = '') {
    for (const item of record?.nodes ?? []) {
      for (const stream of ['stderr', 'stdout', 'log']) add(`${prefix}${stepName(item)} ${stream}`, item[stream]);
      for (const child of [...(item.children ?? []), ...(item.childrenRepeated ?? [])]) {
        if (!saved || !id(child.dagRunId) || seen.has(child.dagRunId)) continue;
        seen.add(child.dagRunId);
        const childStatus = maybe(() => attemptStatus(join(saved.run, 'sub', child.dagRunId), child.dagRunId));
        const label = `child ${child.dagRunId}`;
        add(`${label} run log`, childStatus?.log);
        steps(childStatus, `${label} `);
      }
    }
  }
  steps(status);
  if (active) logs.unshift(...artifacts.map(name => maybe(() => tail(join(active, name)))));
  const excerpts = [...new Set([excerpt(node?.error), ...logs.map(excerpt)])].filter(Boolean).slice(0, 3);
  if (!excerpts.length && (node || failed(status?.status) || rejected)) gaps.push('missing usable failure logs');
  return { stage, excerpts, gaps, logFiles: [...logFiles.values()],
    run: status && { runId, status: status.status, startedAt: status.startedAt, finishedAt: status.finishedAt },
    rejected, taskBlocked: outcome === 'blocked' || report?.kind === 'task' };
}

function readIssue(c) {
  if (!c.issue) return;
  const issue = issueView(c, 'number,title,body,state,url,labels');
  requireThat(issue?.url?.toLowerCase() === c.url && issue.number === Number(c.issue) &&
    ['OPEN', 'CLOSED'].includes(issue.state) && Array.isArray(issue.labels) &&
    issue.labels.every(label => text(label?.name)) && typeof issue.title === 'string' && typeof issue.body === 'string', 'Issue metadata is incomplete');
  return { state: issue.state, url: issue.url, title: excerpt(issue.title), body: evidenceText(issue.body),
    rootCause: issue.body.split('\n').some(line => /^<!-- (?:dag-rca-cause:[a-f0-9]{64}|workflow-kit-rca:https:\/\/github\.com\/[^ ]+|dag-rca-health:[\w-]+) -->\r?$/.test(line)),
    labels: issue.labels.map(label => label.name.toLowerCase()) };
}

const evidenceText = value => value.split(/\r?\n/).filter(line => safe(line, 2500)).join('\n').slice(0, 12000);

function writeEvidence(path, evidence) {
  // Leave room for the field name and indentation in Pi read's 50 KiB page.
  // JSON escaping can take up to six bytes per UTF-16 code unit.
  const maxStringBytes = 24 * 1024;
  const prefixLength = 4000;
  const limitString = (_key, value) => typeof value === 'string' && value.length > prefixLength &&
    Buffer.byteLength(JSON.stringify(value)) > maxStringBytes ? `${value.slice(0, prefixLength)}… [truncated]` : value;
  atomicWrite(path, `${JSON.stringify(evidence, limitString, 2)}\n`);
}

// Paged evidence has whitespace overhead; leave other JSON readers at their usual limit.
const readEvidence = path => lstat(path) ? json(readFile(path, 4 * 1024 * 1024)) : undefined;

function collect(c) {
  const primary = maybe(() => history(c.dag, ['--limit', '20']));
  const store = maybe(() => dagu(['config']).match(/^DAG runs:[ \t]+([^\r\n]+)\r?$/m)?.[1]);
  const handoff = maybe(() => getHandoff(c)) ?? (c.dag === 'dag-rca-canary' ?
    { stage: 'verify_notice_limit', detail: 'The scheduled RCA notice canary failed' } : undefined);
  const handlerStage = !c.config.laneFile && handoff?.stage === 'failure';
  const logs = diagnostics(c.state, c.dag, c.runId, store, handlerStage ? undefined : handoff?.stage, c.kind === 'delivery_escalation');
  const current = primary?.find(row => row.runId === c.runId) ?? logs.run;
  const stage = logs.stage ?? (handlerStage ? handoff.stage : 'unknown');
  const issue = maybe(() => readIssue(c));
  const enrich = (rows, state, dag) => rows.map(row => {
    const { stage, excerpts, gaps, rejected } = diagnostics(state, dag, row.runId, store);
    return { ...row, stage, excerpts: excerpts.map(value => value.slice(-600)), gaps, rejected };
  });
  const compare = enrich((primary ?? []).filter(row => row.runId !== c.runId), c.state, c.dag);
  const siblings = {};
  const owningRepo = { name: c.config.name, repo: c.config.repo, root: c.config.root, base: c.config.base };
  const registeredLanes = c.config.laneFile ? { [c.config.name]: { repo: c.config.repo, root: c.config.root } } : {};
  const repositoryBases = { [c.config.repo.toLowerCase()]: c.config.base };
  const historyGaps = [];
  if (!compare.length) historyGaps.push(`${c.dag}: ${primary ? 'no comparison runs' : 'history unavailable'}`);
  if (!store) historyGaps.push('Dagu run store location unavailable');
  // Include every other registered lane DAG: the analyzer need not guess which
  // component is shared before seeing the evidence. Deduplicate .yaml/.yml.
  for (const dag of new Set(readdirSync(c.dags).filter(name => /\.ya?ml$/.test(name)).map(name => name.replace(/\.ya?ml$/, '')))) {
    if (!id(dag) || dag === c.dag) continue;
    const sibling = maybe(() => load(c.dags, dag));
    if (!sibling) {
      if (maybe(() => registration(c.dags, dag))) {
        historyGaps.push(`${dag}: repository configuration unavailable`);
      }
      continue;
    }
    if (sibling.config.laneFile) registeredLanes[sibling.config.name] = { repo: sibling.config.repo, root: sibling.config.root };
    repositoryBases[sibling.config.repo.toLowerCase()] = sibling.config.base;
    const rows = maybe(() => history(dag, ['--limit', '20']));
    if (!rows?.length) historyGaps.push(`${dag}: ${rows ? 'no comparison runs' : 'history unavailable'}`);
    if (rows) siblings[dag] = enrich(rows, dag === `${sibling.config.name}-experiment` ? sibling.experimentState : sibling.state, dag);
  }
  const comparisons = [...compare, ...Object.values(siblings).flat()];
  const recent = row => {
    const time = Date.parse(row.startedAt), incident = Date.parse(current?.startedAt);
    return !Number.isFinite(time) || !Number.isFinite(incident) || time >= incident - 7 * 86400000;
  };
  const signatures = new Set(logs.excerpts.join('\n').split('\n').filter(line => line.length >= 12));
  const recurrence = comparisons.some(row => recent(row) && row.excerpts.join('\n').split('\n').some(line => signatures.has(line)));
  // The failure handler may enqueue before Dagu flips the root status. The
  // recorded handoff establishes the incident; guards recheck drain before writes.
  const missingIncident = [];
  if (!handoff) missingIncident.push('incident handoff missing or unreadable');
  const detail = excerpt(handoff?.detail);
  if (!current && !(logs.taskBlocked && detail)) missingIncident.push('incident run not retained or unreadable');
  if (!logs.excerpts.length && !(logs.taskBlocked && detail)) missingIncident.push('no usable incident log excerpts');
  if (stage === 'unknown') missingIncident.push('failing stage unavailable');
  const incidentGaps = [...logs.gaps];
  if (c.issue && !issue) incidentGaps.push('affected issue metadata unavailable from GitHub');
  const repositoryRules = logs.taskBlocked ? Object.fromEntries(['AGENTS.md', 'docs/constraints.md'].flatMap(path => {
    const value = maybe(() => readFile(join(c.config.root, path)));
    return value ? [[path, evidenceText(value)]] : [];
  })) : undefined;
  const knownCauses = records(c);
  const earlierAttempts = {
    issue: knownCauses.flatMap(cause => (cause.attempts ?? []).filter(attempt =>
      (c.url ? attempt.issueUrl?.toLowerCase() === c.url || (!attempt.issueUrl && attempt.issue === c.issue && attempt.dag === c.dag) :
        !attempt.issueUrl && !attempt.issue && attempt.dag === c.dag) &&
      attempt.incident !== incidentKey(c))),
    causes: knownCauses,
  };
  return { identity: c.identity, workflowKitCli: kitCli, repository: c.config.repo, owningRepo, registeredLanes, repositoryBases,
    knownCauses, earlierAttempts, issue, current, stage, excerpts: logs.excerpts, logFiles: logs.logFiles,
    detail, handoffAt: handoff?.at, history: compare, siblings, historyGaps, incidentGaps, repositoryRules,
    releasable: handoff?.releasable === true,
    missingIncident, recurrence, taskBlocked: logs.taskBlocked };
}

function getHandoff(c) {
  const dir = join(c.state, 'runs', c.runId);
  if (!directory(dir, { missing: true })) return;
  const data = readJson(join(dir, `rca-${c.kind}.json`));
  if (data?.dag === c.dag && data.runId === c.runId && data.issue === (c.issue || undefined)) return data;
}

function dependencyGraph(c) {
  const nodes = new Map();
  const visiting = new Set();
  function visit(url) {
    requireThat(!visiting.has(url), 'RCA dependency cycle');
    if (nodes.has(url)) return nodes.get(url);
    requireThat(nodes.size < 100, 'RCA dependency graph exceeds read budget');
    const match = issuePattern.exec(url);
    requireThat(match, 'Invalid dependency URL');
    const [owner, repo] = match[1].split('/');
    const query = `query($owner:String!, $repo:String!, $number:Int!) {
      repository(owner:$owner,name:$repo) { issue(number:$number) {
        url state body blockedBy(first:100) { totalCount pageInfo { hasNextPage } nodes { url } }
        issueFieldValues(first:100) { totalCount pageInfo { hasNextPage } nodes {
          __typename ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } }
        } }
      } }
    }`;
    const response = json(gh(c, ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${query}`,
      '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${match[2]}`]));
    const node = response?.data?.repository?.issue;
    const complete = conn => conn?.pageInfo?.hasNextPage === false && Array.isArray(conn.nodes) && conn.nodes.length === conn.totalCount;
    requireThat((response?.errors === undefined || (Array.isArray(response.errors) && !response.errors.length)) &&
      node?.url?.toLowerCase() === url && ['OPEN', 'CLOSED'].includes(node.state) &&
      complete(node.blockedBy), 'Incomplete RCA dependency graph');
    visiting.add(url);
    nodes.set(url, node);
    node.children = node.blockedBy.nodes.map(child => visit(child?.url?.toLowerCase()));
    visiting.delete(url);
    return node;
  }
  return visit;
}

const operatorHold = c => [c.state, c.primaryState].some(state => lstat(join(state, 'rca', 'holds', `${c.issue}.json`)));
const blocked = issue => issue.labels.includes('blocked');
const patchLabel = (c, operation) => gh(c, ['issue', 'edit', c.url, `--${operation}-label=blocked`]);

function drained(c) {
  // A running/queued run with no explicit issue can still select this issue.
  // Conservatively wait for an idle primary DAG, plus the reservation read-back.
  return [c.state, c.primaryState].every(state => !lstat(join(state, 'reservations', c.issue))) && [...new Set([c.dag, c.config.name])].every(dag =>
    maybe(() => history(dag, ['--status', 'running,queued,waiting', '--limit', '1']))?.length === 0);
}

function blockedEvent(c) {
  const pages = json(gh(c, ['api', '--paginate', '--slurp', `repos/${c.config.repo}/issues/${c.issue}/events?per_page=100`]));
  requireThat(Array.isArray(pages) && pages.length && pages.every(Array.isArray), 'Cannot verify ownership of blocked label');
  const events = pages.flat().filter(event => ['labeled', 'unlabeled'].includes(event?.event) && event.label?.name?.toLowerCase() === 'blocked');
  requireThat(events.every(event => Number.isSafeInteger(event.id)), 'Malformed blocked label history');
  return events.sort((a, b) => b.id - a.id)[0];
}

function workflowHold(c, e, issue) {
  if (!blocked(issue) || !e.releasable || operatorHold(c)) return;
  const event = blockedEvent(c);
  const actor = json(gh(c, ['api', 'user']))?.login;
  // A removed and re-added label is a new hold, not the incident's hold.
  const startedAt = Date.parse(e.current?.startedAt);
  const handoffAt = Date.parse(e.handoffAt);
  const eventAt = Date.parse(event?.created_at);
  const fromIncident = Number.isFinite(startedAt) ? eventAt >= startedAt :
    !Number.isFinite(handoffAt) || eventAt <= handoffAt;
  if (event?.event === 'labeled' && actor && event.actor?.login === actor && Number.isSafeInteger(event.id) && fromIncident) return event.id;
}

function release(c, job, save, issue) {
  if (!job.holdEvent || !blocked(issue) || operatorHold(c)) return true;
  const event = blockedEvent(c);
  if (event?.event !== 'labeled' || event.id !== job.holdEvent) return true;
  requireThat(!job.releaseClaimed, 'An earlier release of the blocked label could not be confirmed');
  job.releaseClaimed = true;
  save();
  // On a lost response, read back the label. Never repeat the mutation.
  try { patchLabel(c, 'remove'); } catch { /* Read back below. */ }
  const current = maybe(() => readIssue(c));
  if (!current) return false;
  requireThat(!blocked(current) || blockedEvent(c)?.id !== job.holdEvent, 'Release of the blocked label could not be confirmed');
  return true;
}

function verifiedOwner(c, owner) {
  const repo = json(gh(c, ['repo', 'view', `github.com/${owner}`, '--json', 'nameWithOwner,isArchived,isDisabled']));
  requireThat(repo?.nameWithOwner?.toLowerCase() === owner && repo.isArchived === false && repo.isDisabled === false,
    'Component owner repository could not be verified');
}

function causeIssue(c, job, claim, save, prefix) {
  const { verdict: v, cause: { owner, key } } = job;
  const marker = `${markerPrefix}${key} -->`;
  const existing = claim?.issueUrl ?? claim?.url;
  if (existing) {
    requireThat(issuePattern.exec(existing)?.[1] === owner, 'Invalid root-cause claim');
    return { url: existing, marker };
  }
  // Do not use search indexing for a just-created issue. A lost write response
  // can recover the marked issue, but cannot authorize another creation.
  const pages = json(gh(c, ['api', '--paginate', '--slurp', `repos/${owner}/issues?state=all&per_page=100`]));
  requireThat(Array.isArray(pages) && pages.length && pages.every(Array.isArray), 'Cannot enumerate existing RCA issues');
  const matches = pages.flat().filter(issue => !issue?.pull_request && issue.body?.trimEnd().endsWith(marker));
  const url = matches[0]?.html_url?.toLowerCase();
  requireThat(matches.length <= 1 && (!matches.length || issuePattern.exec(url)?.[1] === owner), 'Root-cause issue identity is inconsistent');
  if (url) {
    requireThat(matches[0].state === 'closed' || Array.isArray(matches[0].labels) &&
      !matches[0].labels.some(label => label.name?.toLowerCase() === 'blocked'), 'Root-cause issue may still have a partial setup hold');
    claim.issueUrl = url;
    save();
    return { url, marker };
  }
  requireThat(!claim.creationClaimed, 'Root-cause creation was claimed but no matching issue is visible; inspect the previous write');
  const body = `${prefix}\n\n${v.ticket_body}\n\n${marker}`;
  requireThat(!issueShapeErrors(body).length && !/<!--|```/.test(v.ticket_body), 'Generated RCA ticket does not meet the issue shape');
  claim.creationClaimed = true;
  save();
  const created = maybe(() => checked(process.execPath, [issueCreate, '--repo', owner, `--title=${v.ticket_title}`, '--body-file', '-',
    '--priority', 'Urgent'], EXIT.transient, { input: body, stdio: ['pipe', 'pipe', 'inherit'] }).trim().toLowerCase());
  if (!created) return; // A later sweep can read back the marker, but not recreate.
  requireThat(issuePattern.exec(created)?.[1] === owner, 'RCA helper returned an unexpected issue URL');
  claim.issueUrl = created;
  save();
  return { url: created, marker };
}

function linkCause(c, job, save, issue, record, prefix) {
  const { owner } = record;
  verifiedOwner(c, owner);
  // Validate the target's existing graph before making any Planning writes.
  dependencyGraph(c)(c.url);
  if (!job.holdChecked) {
    const previous = blockedEvent(c)?.id;
    job.holdEvent = workflowHold(c, job.evidence, issue);
    job.holdChecked = true;
    job.takeHold = !blocked(issue);
    save();
    if (job.takeHold) {
      patchLabel(c, 'add');
      const event = blockedEvent(c);
      const actor = json(gh(c, ['api', 'user']))?.login;
      requireThat(event?.event === 'labeled' && actor && event.actor?.login === actor && Number.isSafeInteger(event.id) && event.id !== previous,
        'Cannot confirm ownership of temporary blocked label');
      job.holdEvent = event.id;
      save();
    }
  }
  if (!drained(c)) return;
  requireThat(blocked(readIssue(c)), 'Affected issue lost its blocked hold before dependency setup');
  const cause = causeIssue(c, job, record, save, prefix);
  if (!cause) return;
  const { url, marker } = cause;
  const graph = dependencyGraph(c);
  const root = graph(url);
  const seen = new Set();
  function reachesTarget(node) {
    if (node.url.toLowerCase() === c.url) return true;
    if (seen.has(node)) return false;
    seen.add(node);
    return node.children.some(reachesTarget);
  }
  requireThat(!reachesTarget(root), 'RCA dependency would create a cycle');
  const fields = root.issueFieldValues;
  requireThat(root.body?.trimEnd().endsWith(marker) && fields?.pageInfo?.hasNextPage === false &&
    Array.isArray(fields.nodes) && fields.totalCount === fields.nodes.length &&
    fields.nodes.filter(field => field?.field?.name?.toLowerCase() === 'priority').map(field => field.name?.toLowerCase()).join(',') === 'urgent',
    'Root-cause issue does not have verified Urgent priority');
  if (!graph(c.url).children.some(child => child.url.toLowerCase() === url)) {
    requireThat(!job.linkClaimed, 'A previous dependency write could not be confirmed');
    // Recheck after GitHub reads and issue creation; keep the hold through the write.
    if (!drained(c)) return;
    requireThat(blocked(readIssue(c)), 'Affected issue lost its blocked hold before dependency setup');
    job.linkClaimed = true;
    save();
    try { gh(c, ['issue', 'edit', c.url, `--add-blocked-by=${url}`]); } catch { /* Reconcile by read-back. */ }
    requireThat(dependencyGraph(c)(c.url).children.some(child => child.url.toLowerCase() === url),
      'Native RCA dependency write could not be confirmed');
  }
  job.blocker = url;
  save();
  // Scheduled collect runs reconciliation before emitting its JSON output.
  console.error(`RCA linked ${c.url} as blocked by ${url}`);
}

function packet(c, e, v, reason) {
  const findings = v ? (v.recurrence || e?.recurrence ? 'Recurring' : 'No recurrence reported') : 'Not confirmed';
  const compared = `Compared ${e?.historyCount ?? e?.history?.length ?? 0} runs and ${e?.siblingCount ?? Object.keys(e?.siblings ?? {}).length} sibling DAGs.`;
  return `Decision Packet (${c.kind})\nClassification: ${v?.classification ?? 'ambiguous'}\n${v ? `Summary: ${v.summary}\n` : ''}Root cause: ${v?.root_cause ?? 'Not confirmed'}\n` +
    `Stage: ${e?.stage ?? 'unknown'}\nCausal excerpts:\n${e?.excerpts?.join('\n').slice(0, 1500) || 'Unavailable'}\n` +
    `Recurrence: ${findings}. ${compared}\nPrior RCA attempts: ${e?.attempts ?? 'unknown'}\n` +
    (e?.missingIncident?.length ? `Missing incident evidence: ${e.missingIncident.join('; ')}.\n` : '') +
    (e?.incidentGaps?.length ? `Incident evidence gaps: ${e.incidentGaps.join('; ')}.\n` : '') +
    `Recommended next action: ${reason}. Review the original run before retrying or changing Planning.\n${e?.detail ?? ''}`;
}

const incidentKey = c => `${c.dag}:${c.runId}${c.config.laneFile ? '' : `:${c.kind}`}`;
const jobPath = c => join(c.queue, `job-${hash(`${c.url}:${incidentKey(c)}`)}.json`);
const intakeKey = c => hash(`${c.dag}:${c.runId}:${c.kind}`);
const intakePath = c => join(c.queue, 'intake', `${intakeKey(c)}.json`);

function advance(c, job, save, record, action = job.action) {
  const { evidence: e, verdict: v } = job;
  const issue = maybe(() => readIssue(c));
  if (!issue) return; // GitHub may be part of this outage. Keep the job pending.
  if (issue.state !== 'OPEN') return true;
  const prefix = `Automated RCA for Dagu run ${c.runId}, stage ${e.stage}.`;
  if (action === 'requeue') {
    if (!job.holdChecked) {
      const proof = maybe(() => ({ event: workflowHold(c, e, issue) }));
      if (!proof) return; // Do not escalate a failed read during the outage.
      job.holdEvent = proof.event;
      job.holdChecked = true;
      save();
    }
    return release(c, job, save, issue);
  }
  if (action === 'issue_hygiene') {
    if (!drained(c)) return;
    if (!job.holdChecked) {
      job.holdEvent = workflowHold(c, e, issue);
      job.holdChecked = true;
      save();
    }
    const result = requestRcaHygiene(c, `${v.summary}\n${v.root_cause}`);
    requireThat(result !== 'keep', 'Issue hygiene could not reconcile the criteria without changing scope or rules');
    if (result !== 'edit') return;
    return release(c, job, save, issue);
  }
  if (!job.blocker) {
    linkCause(c, job, save, issue, record, prefix);
    if (!job.blocker) return;
  }
  const blocker = maybe(() => dependencyGraph(c)(job.blocker));
  if (blocker?.state !== 'CLOSED') return;
  return release(c, job, save, readIssue(c));
}

function contextFor(dags, lane, dag, runId, issue, kind) {
  const laneData = load(dags, dag, lane);
  const experiment = dag === `${laneData.config.name}-experiment` || kind.startsWith('experiment_');
  return { ...laneData, dags, dag, runId, issue, kind, experiment, gate: gateDir(dags), queue: join(dags, '.dag-rca'),
    primaryState: laneData.state, state: experiment ? laneData.experimentState : laneData.state,
    identity: [laneData.config.name, dag, runId, issue ?? '', kind].join(':'),
    url: issue ? `https://github.com/${laneData.config.repo.toLowerCase()}/issues/${issue}` : undefined };
}

function withQueue(queue, action) {
  directory(queue, { create: true });
  return locked(join(queue, 'jobs.lock'), action);
}

function withCause(c, cause, action, wait = true) {
  const path = join(c.queue, `cause-${cause.key}.lock`);
  if (wait) return locked(path, action);
  // Dispatch is best effort and can run while another RCA waits for hosted CI.
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o600);
  try {
    const { status } = run('flock', ['-n', '-E', '75', '3'], { stdio: ['ignore', 'ignore', 'inherit', fd] });
    if (status === 75) return;
    requireThat(status === 0, 'Could not lock the RCA cause', EXIT.transient);
    return action();
  } finally { closeSync(fd); }
}

function records(c) {
  return (maybe(() => readdirSync(c.queue)) ?? []).filter(name => /^cause-[a-f0-9]{64}\.json$/.test(name))
    .flatMap(name => {
      const record = maybe(() => readJson(join(c.queue, name)));
      return record?.owner && record?.cause ?
        [{ ...record, key: record.cause, issueUrl: record.issueUrl ?? record.url, attempts: record.attempts ?? [] }] : [];
    });
}

function causeIdentity(c, e, v) {
  const owner = v?.owner_repo?.toLowerCase() || c.config.repo.toLowerCase();
  const stage = String(e.stage ?? 'unknown').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'unknown';
  const cause = v?.cause_key || `fallback-${c.issue || (c.config.laneFile ? 'unknown' : c.dag)}-${stage}`;
  return { owner, cause, key: hash(`${owner}:${cause}`) };
}

function causeState(c, identity) {
  const path = join(c.queue, `cause-${identity.key}.json`);
  const previous = readJson(path);
  const record = { owner: identity.owner, cause: identity.cause, summary: '', status: 'open',
    issueUrl: previous?.url ?? null, fixPr: null, fixCommit: null, verifiedAt: null, attempts: [], notified: false, ...previous };
  return { record, save: () => writeJson(path, record) };
}

function gateEvent(c, cause, e = {}, v = undefined) {
  return { repo: c.config.repo.toLowerCase(), causeRepo: cause?.owner, cause: cause?.cause,
    dag: c.dag, runId: c.runId, issue: c.issue ? Number(c.issue) : undefined,
    operatorReason: v?.task_reason, operatorEvidence: observedEvidence(e),
    retry: { lane: c.config.name, kind: c.kind } };
}

function resetFixedNotice(c, job, record, attempt) {
  if (attempt.gateReset) return;
  markFixed(c.gate, gateEvent(c, job.cause));
  attempt.gateReset = true;
  record.notified = false;
}

function observedEvidence(e) {
  return [...(e.excerpts ?? []), e.detail].filter(text).join('\n');
}

function checkedAttempt(e, v) {
  const evidence = observedEvidence(e);
  if (!v || !text(evidence)) return;
  const record = { cause: { evidence: `${v.root_cause}\n${evidence}` },
    change: v.change, replay: v.replay };
  return validateAttemptRecord(record).valid ? record : undefined;
}

function decision(c, e, v, cause, work) {
  const notice = checkedAttempt(e, v) &&
    previewNotice(c.gate, gateEvent(c, cause, e, v)).action;
  const hasIssue = Boolean(c.config.laneFile && c.issue);
  if (!hasIssue && notice === 'notify' && e.issue?.state !== 'CLOSED') return escalate(failureLimit);
  const planned = routeVerdict({ ...e, hasIssue, notice, operatorEvidence: observedEvidence(e) }, v);
  if (!hasIssue && ['issue_hygiene', 'rereview_retained'].includes(planned.route)) {
    return escalate('No delivery lane issue for the requested recovery');
  }
  if (planned.route !== 'rereview_retained') return planned;

  const candidate = maybe(() => retainedReport(c, work));
  if (['PASS', 'FAIL'].includes(candidate?.outcome)) {
    const { path, digest, outcome } = candidate;
    return { ...planned, retainedInput: { path, digest, outcome } };
  }
  return escalate('No retained experiment candidate with a PASS or FAIL verdict');
}

function saveHistory(c, update) {
  const dir = join(c.queue, 'history');
  directory(dir, { create: true });
  const path = join(dir, `${c.runId}.json`);
  const history = readJson(path) ?? { runId: c.runId, incidents: {} };
  const key = `${c.dag}:${c.runId}:${c.kind}`;
  history.incidents[key] = { lane: c.config.name, dag: c.dag, runId: c.runId, issue: c.issue, kind: c.kind,
    ...history.incidents[key], ...update };
  writeJson(path, history);
}

function reopen(c, record, attempt) {
  if (!attempt.recurrence) return;
  if (record.issueUrl && !attempt.reopenCommented) {
    const match = issuePattern.exec(record.issueUrl);
    requireThat(match, 'Invalid linked RCA issue');
    const issue = json(gh(c, ['issue', 'view', record.issueUrl, '--json', 'state']));
    requireThat(['OPEN', 'CLOSED'].includes(issue?.state), 'Could not read root-cause issue state');
    if (issue.state === 'CLOSED') gh(c, ['issue', 'reopen', record.issueUrl]);
    commentOnce({ ...c, config: { ...c.config, repo: match[1] }, issue: match[2] }, 'rca-recurrence',
      `The cause recurred in ${c.dag} run ${c.runId}, stage ${attempt.stage}. Affected issue: ${c.url ?? 'unrecorded'}.`);
    attempt.reopenCommented = true;
  }
}

function recordFailure(c, job, record, attempt) {
  if (!validateAttemptRecord(attempt.check).valid) return;
  const reason = attempt.fixFailure ?? job.reason;
  const decisionPacket = () => packet(c, job.evidence, job.verdict, reason);
  if (job.action === 'escalate_t3' || attempt.fixFailure) {
    // The work directory can expire before a notice is reconciled.
    try { atomicWrite(join(job.work, 'decision-packet.txt'), decisionPacket()); }
    catch (error) { console.error(`dag-rca decision packet: ${error.message}`); }
  }
  const event = gateEvent(c, job.cause, job.evidence, job.verdict);
  const admission = admit(c.gate, event, { recordOnly: true });
  if (admission.action === 'queue') {
    if (['unreadable counter', 'invalid counter'].includes(admission.reason)) {
      throw new Error(admission.reason);
    }
    return;
  }
  const attempts = records(c).flatMap(cause => cause.attempts)
    .filter(a => admission.runs.includes(a.runId) && validateAttemptRecord(a.check).valid)
    .sort((a, b) => a.at.localeCompare(b.at))
    .map((a, index) => `Attempt ${index + 1}: ${a.dag} run ${a.runId}, issue ${a.issue ?? 'unknown'}, stage ${a.stage}\n` +
      `${a.summary}\nAction: ${a.action}${a.fixPr ? ` (${a.fixPr})` : ''}\nChange: ${a.check.change}\nReplay: ${a.check.replay}`).join('\n\n');
  const key = hash(`${job.cause.key}:${c.runId}`);
  const noticeState = { required: true, gate: c.gate, event, attempt: attempt.check,
    stateFile: join(c.queue, `t3-thread-cause-${key}`), untrackedStartFile: join(c.queue, `t3-untracked-cause-${key}`) };
  requireThat(notifyRun(c, 'RCA decision required', `${decisionPacket()}\n\n${attempts}`, true, noticeState),
    'RCA notice could not be confirmed', EXIT.transient);
  record.notified = true;
  record.status = 'escalated';
}

function git(path, args) {
  return checked('git', args, EXIT.transient, { cwd: path, stdio: ['ignore', 'pipe', 'inherit'] }).trim();
}

function owningLane(e, owner) {
  return Object.entries(e.registeredLanes).flatMap(([name, lane]) =>
    lane.repo.toLowerCase() === owner.toLowerCase() ? [{ ...lane, name }] : [])[0];
}

function checkout(work, e, owner = e.owningRepo.repo) {
  requireThat(repoSlug.test(owner), 'Invalid RCA checkout repository');
  owner = owner.toLowerCase();
  const path = join(work, 'checkout');
  const manifest = join(work, 'checkout.json');
  const existing = readJson(manifest);
  if (existing) {
    requireThat(existing.repo === owner && lstat(join(path, '.git'))?.isDirectory(), 'RCA checkout already belongs to a different repository');
    requireThat(resolveFixGate(owningLane(e, owner), path), missingFixGate(owner), EXIT.unavailable);
    return existing;
  }
  const lane = owningLane(e, owner);
  if (lane) requireThat(resolveFixGate(lane), missingFixGate(owner), EXIT.unavailable);
  const repo = `https://github.com/${owner}.git`;
  const source = lane ? git(lane.root, ['remote', 'get-url', 'origin']) : repo;
  const base = e.repositoryBases?.[owner] ?? json(gh(null, ['repo', 'view', owner, '--json', 'defaultBranchRef']))?.defaultBranchRef?.name;
  requireThat(text(base) && text(source), 'Missing repository origin or base branch');
  directory(work);
  git(work, ['clone', '--branch', base, '--single-branch', '--', source, path]);
  const baseCommit = git(path, ['rev-parse', `refs/remotes/origin/${base}`]);
  const result = { repo: owner, base, baseCommit, path };
  writeJson(manifest, result);
  requireThat(resolveFixGate(lane, path), missingFixGate(owner), EXIT.unavailable);
  return result;
}

function cleanHead(path) {
  requireThat(!git(path, ['status', '--porcelain']), 'RCA checkout has uncommitted changes');
  return git(path, ['rev-parse', 'HEAD']);
}

function replayAt(job, path, commit, phase) {
  const scratch = mkdtempSync(join(job.work, 'replay-'));
  const checkout = join(scratch, 'checkout');
  try {
    git(path, ['worktree', 'add', '--detach', checkout, commit]);
    const result = run('bash', ['-e', '-c', job.verdict.verify_cmd], { cwd: checkout,
      env: { ...process.env, RCA_WORK: job.work, RCA_CHECKOUT: checkout }, stdio: ['ignore', 'inherit', 'inherit'] });
    console.error(`dag-rca replay ${phase}: ${commit} exited ${result.status}`);
    return result.status;
  } finally {
    try {
      if (lstat(checkout)) git(path, ['worktree', 'remove', '--force', checkout]);
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  }
}

const failedChecks = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'CANCELLED', 'STARTUP_FAILURE', 'STALE']);
const passedChecks = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const checkResult = check => check?.conclusion || check?.state;

function fixPrFailure(pr, head) {
  if (pr.state === 'MERGED') return;
  if (pr.state === 'CLOSED') return 'PR was closed without merging';
  if (pr.headRefOid !== head) return 'fix PR head changed after approval';
  if (pr.mergeStateStatus === 'DIRTY') return 'PR has a merge conflict';
  if (pr.mergeStateStatus === 'BEHIND') return 'fix PR is behind base branch';
  const failed = pr.statusCheckRollup?.find(check => failedChecks.has(checkResult(check)));
  if (failed) return `PR check ${failed.name || failed.context || 'unknown'} ended with ${checkResult(failed)}`;
}

function recordFixFailure(attempt, failure, save) {
  attempt.fixFailure = failure;
  attempt.check.replay += `; ${failure}`;
  save();
}

function approvedFix(c, job, record, attempt, save, { nonBlocking }) {
  const { work, verdict: v } = job;
  const fix = readJson(join(work, 'checkout.json'));
  requireThat(fix?.repo === record.owner && fix.path === join(work, 'checkout') &&
    oid.test(fix.baseCommit) && text(v?.verify_cmd), 'RCA fix requires an isolated checkout and verification replay');
  const { path, base, repo } = fix;
  const approved = readFile(join(work, 'qa.txt')).trim().split(/\r?\n/).at(-1);
  const head = cleanHead(path);
  requireThat(approved === `APPROVE ${head}` && head !== fix.baseCommit, 'Expected independent QA approval of the exact fix commit');
  const branch = git(path, ['branch', '--show-current']);
  requireThat(id(branch) && branch !== base && branch.startsWith('rca-') && (!v.fix_branch || branch === v.fix_branch), 'Expected the RCA fix branch');
  git(path, ['merge-base', '--is-ancestor', fix.baseCommit, head]);
  const options = { cwd: path };
  const mergeFields = 'url,headRefOid,baseRefName,state,mergeCommit';
  const prFields = `${mergeFields},mergeStateStatus,statusCheckRollup`;
  const view = () => {
    const pr = json(gh(c, ['pr', 'view', job.fixPr, '--json', prFields], options));
    requireThat(pr?.url === job.fixPr && pr.baseRefName === base, 'PR does not match the approved fix');
    return pr;
  };
  const recordTerminalFailure = pr => {
    const failure = fixPrFailure(pr, head);
    if (!failure) return false;
    recordFixFailure(attempt, failure, save);
    return true;
  };

  job.fixPr ??= attempt.fixPr;
  if (!job.fixPr) {
    const gate = readJson(join(work, 'gate-result.json'));
    requireThat(gate?.passed === true && gate.repo === repo && gate.head === head && gate.base === fix.baseCommit,
      'Expected a passing repository gate for the exact approved fix commit');
    const red = replayAt(job, path, fix.baseCommit, 'base');
    requireThat(red > 0 && red !== 126 && red !== 127, 'Verification replay must fail on the base commit', EXIT.reject);
    requireThat(replayAt(job, path, head, 'fix') === 0, 'Verification replay must pass on the approved fix commit', EXIT.reject);
    attempt.check.replay = `Base ${fix.baseCommit} exited ${red}; approved fix ${head} passed`;
    save();
    const matches = json(gh(c, ['pr', 'list', '--repo', repo, '--head', branch, '--base', base, '--state', 'all', '--json', mergeFields], options));
    let url = matches.find(pr => pr.headRefOid === head && ['OPEN', 'MERGED'].includes(pr.state))?.url;
    if (!url) {
      git(path, ['push', 'origin', `HEAD:refs/heads/${branch}`]);
      url = gh(c, ['pr', 'create', '--repo', repo, '--head', branch, '--base', base,
        '--title', v.ticket_title || v.summary, '--body-file', '-'],
      { ...options, input: `${v.root_cause}\n\nRCA for ${c.dag} run ${c.runId}.\n`, stdio: ['pipe', 'pipe', 'inherit'] }).trim();
    }
    requireThat(text(url), 'Could not identify the fix PR', EXIT.transient);
    job.fixPr = attempt.fixPr = record.fixPr = url;
    job.done = false;
    save();
  }

  let pr = view();
  if (recordTerminalFailure(pr)) return true;
  if (pr.state === 'OPEN' && !nonBlocking) {
    const polls = Number(process.env.RCA_CI_REGISTER_POLLS ?? 12);
    const interval = Number(process.env.RCA_CI_REGISTER_INTERVAL_MS ?? 5000);
    requireThat(Number.isSafeInteger(polls) && polls > 0 && Number.isSafeInteger(interval) && interval >= 0,
      'Invalid RCA CI registration polling settings');
    for (let poll = 1; pr.state === 'OPEN' && !pr.statusCheckRollup?.length && poll < polls; poll++) {
      if (interval) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, interval);
      pr = view();
      if (recordTerminalFailure(pr)) return true;
    }
  }
  if (pr.state === 'OPEN') {
    const checks = pr.statusCheckRollup ?? [];
    if (nonBlocking) {
      if (!checks.length || !checks.every(check => passedChecks.has(checkResult(check)))) return false;
    } else {
      requireThat(checks.length > 0, 'No checks registered for the fix PR yet', EXIT.transient);
      try {
        gh(c, ['pr', 'checks', pr.url, '--watch'], options);
      } catch (error) {
        const current = maybe(() => view());
        if (current && recordTerminalFailure(current)) return true;
        if (current?.state !== 'MERGED') throw error;
        pr = current;
      }
    }
  }
  if (pr.state === 'OPEN') {
    let mergeError;
    try {
      gh(c, ['pr', 'merge', pr.url, '--match-head-commit', head, '--squash', '--delete-branch'], options);
    } catch (error) { mergeError = error; }
    pr = view();
    if (recordTerminalFailure(pr)) return true;
    if (pr.state !== 'MERGED' && mergeError) throw mergeError;
  }
  requireThat(pr.state === 'MERGED' && oid.test(pr.mergeCommit?.oid), 'Could not verify the fix PR merge');
  if (pr.headRefOid !== head) {
    recordFixFailure(attempt, 'fix PR head changed after approval', save);
    return true;
  }
  attempt.fixCommit = record.fixCommit = pr.mergeCommit.oid;
  save();
  return true;
}

function verifyFix(job, record, attempt, save) {
  const { path, base } = readJson(join(job.work, 'checkout.json'));
  requireThat(path === join(job.work, 'checkout') && oid.test(attempt.fixCommit), 'Fix PR merge has not been recorded');
  git(path, ['fetch', 'origin', base]);
  if (replayAt(job, path, attempt.fixCommit, 'merged') !== 0) {
    recordFixFailure(attempt, 'Verification replay must pass on the merged commit', save);
    return;
  }
  attempt.check.replay += `; merged commit ${attempt.fixCommit} passed`;
  attempt.verified = true;
  record.status = 'fixed';
  record.verifiedAt = new Date().toISOString();
}

function retainedReport(c, work) {
  requireThat(c.experiment && c.issue, 'Retained re-review requires an experiment issue');
  const dir = join(c.state, 'runs', c.runId);
  const retained = [join(dir, 'report.md'), join(dir, 'review', 'report.md'), join(c.state, 'pi', c.runId, 'runner', 'report.md')]
    .find(path => lstat(path)?.isFile());
  requireThat(retained, 'No retained experiment report');
  const draft = join(work, 'retained-report.md');
  const path = lstat(draft) ? draft : retained;
  const report = readReport(path, loadLane(c.config.laneFile).reportLimit);
  return { path, report, digest: hash(report), outcome: report.split('\n')[0].slice('VERDICT: '.length) };
}

function publishRetained(c, job, attempt, save) {
  const { report, outcome, digest } = retainedReport(c, job.work);
  requireThat(['PASS', 'FAIL'].includes(outcome) && !unsafeText(report), 'Retained review requires a publishable experiment result');
  const approval = readFile(join(job.work, 'retained-review.txt')).trim().split(/\r?\n/);
  requireThat(approval.includes(`REPORT SHA256: ${digest}`) && approval.at(-1) === `APPROVE ${outcome}`, 'Retained report approval does not match its verdict and bytes');
  const issue = readIssue(c);
  if (!job.holdChecked) {
    job.holdEvent = workflowHold(c, job.evidence, issue);
    job.holdChecked = true;
    save();
  }
  const fence = '`'.repeat(Math.max(4, ...[...report.matchAll(/`+/g)].map(match => match[0].length + 1)));
  commentOnce(c, 'experiment', `Experiment verdict: **${outcome}**\n\n${fence}text\n${report}${fence}`);
  issueClose(c);
  if (!release(c, job, save, readIssue(c))) return;
  if (outcome === 'PASS') {
    requireThat(notifyRun(c, 'experiment PASS', `Experiment verdict: PASS\n${report.split('\n')[1]}\n${c.url}\nOperator decision: whether to file an implementation issue.\n`),
      'Experiment PASS notice could not be confirmed', EXIT.transient);
  }
  attempt.verified = true;
  return true;
}

function processJob(c, job, { phase = 'action', nonBlocking = false } = {}) {
  if (job.done) return true;
  const { record, save: saveCause } = causeState(c, job.cause);
  const attempt = record.attempts.find(attempt => attempt.incident === incidentKey(c));
  requireThat(attempt, 'Missing RCA attempt for pending action');
  const save = () => {
    saveCause();
    writeJson(jobPath(c), job);
    withQueue(c.queue, () => saveHistory(c, { cause: job.cause, attempt, done: !!job.done }));
  };
  let recoveryAttempted = false;
  try {
    if (['requeue', 'enroll_credential'].includes(job.action)) {
      // A queued release can outlive the policy or notice state that admitted it.
      const planned = decision(c, job.evidence, job.verdict, job.cause, job.work);
      job.action = attempt.action = planned.route === 'requeue' ? 'requeue' : 'escalate_t3';
      job.reason = planned.reason;
    }
    if (c.issue && c.config.laneFile) reopen(c, record, attempt);
    let done, holdError;
    if (job.action === 'escalate_t3') {
      if (!job.escalationHoldDone && c.issue && c.config.laneFile) {
        try {
          const issue = readIssue(c);
          if (issue.state === 'OPEN' && !blocked(issue)) patchLabel(c, 'add');
          job.escalationHoldDone = true;
        } catch (error) { holdError = error; }
      }
      done = true;
    } else if (job.action === 'fix_pr') {
      if (phase !== 'verify' && !attempt.fixCommit && !attempt.fixFailure &&
        !approvedFix(c, job, record, attempt, save, { nonBlocking })) {
        job.done = false;
        save();
        return false;
      }
      if (!attempt.fixFailure && phase !== 'action') {
        if (!attempt.verified) verifyFix(job, record, attempt, save);
        if (attempt.verified) {
          resetFixedNotice(c, job, record, attempt);
          save();
        }
      }
      if (attempt.fixFailure) {
        recoveryAttempted = true;
        recordFailure(c, job, record, attempt);
        done = true;
      } else if (attempt.verified) {
        const delivery = c.issue && c.config.laneFile;
        if (delivery) directory(c.state, { create: true });
        done = !delivery || locked(c.state, () => advance(c, job, save, record, 'requeue'), true);
      }
    } else if (job.action === 'rereview_retained') {
      done = locked(c.state, () => publishRetained(c, job, attempt, save), true);
    } else if (job.action === 'noop' || !c.issue || !c.config.laneFile) done = true;
    else {
      directory(c.state, { create: true });
      done = locked(c.state, () => advance(c, job, save, record), true);
    }
    recoveryAttempted = true;
    if (!attempt.verified && job.action !== 'fix_pr' && !job.escalationRecorded) {
      save();
      recordFailure(c, job, record, attempt);
      if (job.action === 'escalate_t3') job.escalationRecorded = true;
    }
    // Keep the job pending if the label could not be applied, but still
    // record the Decision Packet and deliver any admitted notice.
    if (holdError) throw holdError;
    job.done = Boolean(done);
    delete attempt.error;
  } catch (error) {
    attempt.error = excerpt(error.message) || 'RCA action failed; see the RCA run logs';
    console.error(`dag-rca: ${error.message}`);
    if (!recoveryAttempted && !attempt.verified && !(job.action === 'fix_pr' && (job.fixPr || attempt.fixPr))) {
      attempt.check.replay += `; recovery error: ${attempt.error}`;
      save();
      try { recordFailure(c, job, record, attempt); }
      catch (noticeError) { console.error(`dag-rca notice: ${noticeError.message}`); }
    }
    save();
    if (phase !== 'reconcile') throw error;
    return;
  }
  save();
  return job.done;
}

function isRecurrence(c, record) {
  if (record.status === 'fixed') return true;
  if (!record.issueUrl) return false;
  return maybe(() => json(gh(c, ['issue', 'view', record.issueUrl, '--json', 'state'])))?.state === 'CLOSED';
}

function apply(c, e, v, work, fallback = false) {
  directory(c.queue, { create: true });
  const path = jobPath(c);
  return locked(`${path}.lock`, () => applyLocked(c, e, v, work, fallback, path));
}

function applyLocked(c, e, v, work, fallback, path) {
  const previous = readJson(path);
  if (previous?.done) return;
  const cause = previous?.cause ?? causeIdentity(c, e, v ?? previous?.verdict);
  return withCause(c, cause, () => {
    const pending = readJson(path);
    if (pending?.done) return;
    if (pending?.cause) {
      if (fallback && ['fix_pr', 'rereview_retained'].includes(pending.action)) {
        const { record, save } = causeState(c, pending.cause);
        const attempt = record.attempts.find(a => a.incident === incidentKey(c));
        if (pending.action === 'fix_pr' && (pending.fixPr || attempt?.fixPr)) return;
        if (!attempt?.verified) {
          requireThat(attempt, 'Missing RCA attempt for pending action');
          if (attempt.fixCommit) return recordFailure(c, pending, record, attempt);
          pending.action = attempt.action = 'escalate_t3';
          pending.reason = 'Recovery did not complete; verify the failure before retrying';
          save();
          writeJson(path, pending);
        }
      }
      return processJob(c, pending);
    }
    const { record, save } = causeState(c, cause);
    let planned = decision(c, e, v, cause, work);
    if (planned.route === 'noop') return;
    if (fallback && !['escalate_t3', 'requeue'].includes(planned.route)) {
      planned = escalate('Recovery did not complete; verify the failure before retrying');
    }
    const action = planned.route;
    const check = checkedAttempt(e, v);
    if (!check) {
      withQueue(c.queue, () => saveHistory(c, { stage: e.stage, diagnosis: 'missing or invalid checked attempt' }));
      return recordDeferredIncident(c.gate, gateEvent(c, cause), 'missing or invalid checked attempt');
    }
    const existing = record.attempts.find(a => a.incident === incidentKey(c));
    if (!existing) {
      const recurrence = isRecurrence(c, record);
      if (recurrence) record.status = 'reopened';
      const summary = v?.summary ?? e.detail ?? 'RCA investigation did not produce a verdict';
      record.summary = summary;
      record.attempts.push({ incident: incidentKey(c), issue: c.issue ?? null, issueUrl: c.url,
        dag: c.dag, runId: c.runId, stage: e.stage, summary, action, check, fixPr: null, fixBranch: v?.fix_branch, verified: false, at: new Date().toISOString(), recurrence });
      save();
    }
    const evidence = { stage: e.stage, taskBlocked: e.taskBlocked, releasable: e.releasable,
      current: e.current, handoffAt: e.handoffAt, detail: e.detail,
      historyCount: e.history?.length, siblingCount: Object.keys(e.siblings ?? {}).length,
      excerpts: e.excerpts, recurrence: e.recurrence, attempts: record.attempts.length - 1,
      missingIncident: e.missingIncident, incidentGaps: e.incidentGaps };
    const job = { action, reason: planned.reason, evidence, verdict: v, cause, work,
      lane: c.config.name, dag: c.dag, runId: c.runId, issue: c.issue, kind: c.kind };
    writeJson(path, job);
    return processJob(c, job);
  });
}

function writeHandoff(c, { stage, detail, releasable = false }, at = new Date().toISOString()) {
  const dir = join(c.state, 'runs', c.runId);
  directory(dir, { create: true });
  writeJson(join(dir, `rca-${c.kind}.json`), { dag: c.dag, runId: c.runId, issue: c.issue,
    stage, detail, releasable: releasable === true, at });
}

// Call under deferred.lock for intake and deferred retries.
function enqueueAnalysis(c) {
  requireThat(c.dag !== 'dag-rca', 'RCA must not enqueue itself');
  const intakeId = `rca-${intakeKey(c).slice(0, 32)}`;
  if (readJson(intakePath(c))?.enqueued) return;
  try {
    dagu(['enqueue', 'dag-rca', '--params',
      `LANE=${c.config.name} DAG=${c.dag} RUN_ID=${c.runId} ISSUE=${c.issue ?? ''} KIND=${c.kind}`,
      '--run-id', intakeId]);
  } catch (error) {
    // A lost enqueue response must not submit another run on the next sweep.
    if (!maybe(() => history('dag-rca', ['--run-id', intakeId]))?.some(row => row.runId === intakeId)) throw error;
  }
  directory(dirname(intakePath(c)), { create: true });
  writeJson(intakePath(c), { enqueued: true, runId: intakeId });
}

function notifySelfFailure(c, event, reason) {
  const check = { cause: { evidence: reason }, change: 'Retained the failed RCA run without enqueuing another RCA run',
    replay: `Dagu reported failure for dag-rca run ${c.runId}` };
  const admission = admit(c.gate, event, { recordOnly: true });
  if (admission.action === 'queue') return !['unreadable counter', 'invalid counter'].includes(admission.reason);
  const key = hash(`${c.dag}:${c.runId}:${c.kind}`);
  return notifyRun(c, 'RCA workflow failed', `Summary: ${reason}\nReview the retained dag-rca run before retrying.`, true, {
    gate: c.gate, event, attempt: check, stateFile: join(c.queue, `t3-thread-self-${key}`),
    untrackedStartFile: join(c.queue, `t3-untracked-self-${key}`),
  });
}

function deferSelfFailure(dags, values) {
  const { 'run-id': runId, kind = 'infrastructure', stage = 'failure' } = values;
  requireThat(id(runId) && kind === 'infrastructure' && text(stage), 'Invalid RCA workflow failure');
  directory(join(dags, '.dag-rca'), { create: true });
  locked(join(dags, '.dag-rca', 'deferred.lock'), () => {
    const reason = 'The dag-rca workflow failed';
    const event = { dag: 'dag-rca', runId, retry: { kind, stage, detail: reason } };
    // Persist before resolving the registration or delivering the notice.
    recordDeferredIncident(gateDir(dags), event, reason);
    const c = contextFor(dags, undefined, event.dag, runId, undefined, kind);
    if (!getHandoff(c)) writeHandoff(c, event.retry);
    notifySelfFailure(c, { ...event, repo: c.config.repo.toLowerCase(), cause: 'rca.workflow-failed' }, reason);
  });
}

function reconcile(dags) {
  const queue = join(dags, '.dag-rca');
  if (!lstat(queue)) return;
  for (const name of readdirSync(queue).filter(name => /^job-[a-f0-9]{64}\.json$/.test(name))) {
    try {
      const path = join(queue, name);
      const job = readJson(path);
      if (!job || job.done) continue;
      const c = contextFor(dags, job.lane, job.dag, job.runId, job.issue, job.kind);
      if (jobPath(c) !== path) continue;
      const attempt = job.cause && causeState(c, job.cause).record.attempts.find(a => a.incident === incidentKey(c));
      if (!validateAttemptRecord(attempt?.check).valid) {
        recordDeferredIncident(c.gate, gateEvent(c, job.cause), 'legacy job lacks a checked attempt');
        rmSync(path);
        continue;
      }
      if (job.action === 'fix_pr' && !job.fixPr && !attempt.fixPr && !attempt.fixCommit) continue;
      withCause(c, job.cause, () => processJob(c, readJson(path), { phase: 'reconcile', nonBlocking: true }), false);
    } catch (error) { console.error(`dag-rca reconciliation: ${error.message}`); }
  }
  const deferred = join(gateDir(dags), 'deferred');
  let deferredFailures = 0;
  locked(join(queue, 'deferred.lock'), () => {
    for (const name of lstat(deferred) ? readdirSync(deferred) : []) {
      if (!/^[a-f0-9-]+\.json$/.test(name)) continue;
      const path = join(deferred, name);
      let dag;
      try {
        const { event, at, reason } = readJson(path);
        dag = event?.dag;
        const retry = event?.retry;
        if (!retry || (retry.lane && !id(retry.lane)) || !id(dag) || !id(event.runId) || !kinds.includes(retry.kind)) continue;
        const issue = event.issue ? String(event.issue) : undefined;
        if (issue && !positive.test(issue)) continue;
        const c = contextFor(dags, retry.lane, dag, event.runId, issue, retry.kind);
        if (dag === 'dag-rca') {
          if (!getHandoff(c)) writeHandoff(c, retry, at);
          if (notifySelfFailure(c, { ...event, repo: c.config.repo.toLowerCase(), cause: 'rca.workflow-failed' }, reason)) rmSync(path);
          continue;
        }
        if (retry.writeHandoff && !getHandoff(c)) writeHandoff(c, retry, at);
        let enqueueError;
        try { if (!retry.enqueued) enqueueAnalysis(c); }
        catch (error) { enqueueError = error; }
        const noticed = !retry.writeHandoff || notifyRcaOutage(c, c.gate, event, reason);
        if (enqueueError) throw enqueueError;
        if (noticed) rmSync(path);
      } catch (error) {
        // A failed retry of dispatch's own incident must not create another
        // dispatch failure every sweep. Keep it durable and log the error.
        if (dag !== 'dispatch' && dag !== 'dag-rca') deferredFailures++;
        console.error(`dag-rca deferred reconciliation (${name}): ${error.message}`);
      }
    }
  });
  requireThat(!deferredFailures, `Deferred RCA reconciliation failed for ${deferredFailures} incident(s)`, EXIT.transient);
}

function enqueueIncident(dags, values) {
  const { lane, dag, 'run-id': runId, issue, kind, stage } = values;
  requireThat(id(dag) && id(runId) && (!issue || positive.test(issue)) && kinds.includes(kind) && text(stage),
    'rca enqueue [--lane FILE] --dag DAG --run-id ID [--issue NUM] --kind KIND --stage STAGE [--releasable] [--detail TEXT]');
  requireThat(dag !== 'dag-rca', 'Use rca fallback for failures of dag-rca itself');
  const c = contextFor(dags, undefined, dag, runId, issue || undefined, kind);
  if (lane) requireThat(c.config.laneFile && realpathSync(lane) === realpathSync(c.config.laneFile), 'RCA lane does not match registration');
  const intake = () => {
    if (!getHandoff(c)) writeHandoff(c, values);
    try {
      enqueueAnalysis(c);
    } catch (error) {
      deferRcaOutage(c, c.gate, kind, values.detail, stage, values.releasable === true, error.message);
    }
  };
  directory(c.queue, { create: true });
  return locked(join(c.queue, 'deferred.lock'), intake);
}

export function rca(args) {
  const { values, positionals: [cmd, ...extra] } = options(args, {
    work: { type: 'string' }, repo: { type: 'string' }, lane: { type: 'string' }, dag: { type: 'string' },
    'run-id': { type: 'string' }, issue: { type: 'string' }, kind: { type: 'string' }, stage: { type: 'string' },
    detail: { type: 'string' }, releasable: { type: 'boolean' },
  }, true);
  requireThat(!extra.length && ['enqueue', 'reconcile', 'checkout', 'collect', 'plan', 'requeue', 'file-issue', 'issue-hygiene',
    'enroll-credential', 'escalate-t3', 'fix-pr', 'verify', 'rereview-retained', 'fallback'].includes(cmd), 'rca COMMAND [--work DIR]');
  const dags = process.env.DAGU_DAGS_DIR || join(process.env.DAGU_HOME || join(process.env.HOME ?? '', '.dagu'), 'dags');
  if (cmd === 'enqueue') return void enqueueIncident(dags, values);
  if (cmd === 'reconcile') return reconcile(dags);
  if (cmd === 'fallback' && values.dag === 'dag-rca') deferSelfFailure(dags, values);
  const work = resolve(values.work ?? '.');
  const evidence = join(work, 'evidence.json');
  const plan = join(work, 'plan.json');
  if (cmd === 'checkout') return emit(checkout(work, readEvidence(evidence), values.repo));
  const { LANE: lane, DAG: dag, RUN_ID: runId, ISSUE: issue = '', KIND: kind } = process.env;
  if (![lane, dag, runId, issue, kind].some(Boolean)) {
    if (cmd === 'collect') return emit({ analyze: 'no', missing: 'no', work, bin: kitBin });
    if (cmd === 'plan') return emit({ route: 'noop' });
    if (cmd === 'fallback') return;
  }
  const valid = (!lane || id(lane)) && id(dag) && id(runId) && (!issue || positive.test(issue)) && kinds.includes(kind);
  if (cmd === 'fallback' && !valid) {
    return void recordDeferredIncident(gateDir(dags), { lane, dag, runId, issue, kind }, 'invalid RCA incident parameters');
  }
  requireThat(valid, 'Invalid RCA lane, DAG, run, issue, or kind');
  let c;
  try {
    c = contextFor(dags, lane, dag, runId, issue || undefined, kind);
  } catch (error) {
    if (cmd !== 'fallback') throw error;
    return void recordDeferredIncident(gateDir(dags),
      { dag, runId, issue: issue ? Number(issue) : undefined, retry: { lane, kind } }, error.message);
  }
  const { identity } = c;
  if (cmd === 'collect') {
    directory(work, { create: true });
    const e = collect(c);
    const pending = maybe(() => readJson(jobPath(c)));
    if (e.issue?.state !== 'CLOSED' && !pending?.verdict && !resolveFixGate(e.owningRepo)) {
      const reason = missingFixGate(e.owningRepo.repo);
      if (c.config.laneFile && c.issue) e.gateUnavailable = reason;
      else e.fixGateUnavailable = reason;
      atomicWrite(join(work, 'decision-packet.txt'), packet(c, e, undefined, reason));
      console.error(reason);
    }
    e.analyze = e.issue?.state !== 'CLOSED' && !pending?.verdict && !e.gateUnavailable;
    writeEvidence(evidence, e);
    withQueue(c.queue, () => saveHistory(c, { stage: e.stage, logFiles: e.logFiles,
      missingIncident: e.missingIncident, incidentGaps: e.incidentGaps, gateUnavailable: e.gateUnavailable, collectedAt: new Date().toISOString() }));
    return emit({ analyze: e.analyze ? 'yes' : 'no', missing: e.missingIncident.length ? 'yes' : 'no', work, bin: kitBin });
  }
  const e = maybe(() => readEvidence(evidence));
  const saved = maybe(() => readJson(plan));
  // The DAG supplies its stdout log; standalone CLI callers can supply a work file.
  const verdictFile = process.env.RCA_VERDICT_FILE ?? join(work, 'verdict.json');
  if (cmd === 'fallback') {
    const handoff = maybe(() => getHandoff(c));
    const incident = e?.identity === identity ? e : { stage: handoff?.stage ?? 'unknown', detail: excerpt(handoff?.detail), releasable: handoff?.releasable };
    if (incident.gateUnavailable || (saved?.identity === identity && saved.gateUnavailable)) return;
    const verdict = saved?.identity === identity ? saved.verdict : e?.identity === identity ?
      maybe(() => parseVerdict(readFile(verdictFile, 16384))) : undefined;
    return void apply(c, incident, verdict, work, true);
  }
  requireThat(e?.identity === identity, 'RCA evidence is missing or belongs to another event');
  if (cmd === 'plan') {
    const pending = maybe(() => readJson(jobPath(c)));
    let verdict = pending?.verdict;
    if (verdict == null && e.analyze !== false) {
      // An unavailable verdict can be deferred; a readable invalid verdict must report its contract error.
      const source = maybe(() => readFile(verdictFile, 16384));
      if (source !== undefined) verdict = parseVerdict(source);
    }
    const cause = pending?.cause ?? causeIdentity(c, e, verdict);
    requireThat(pending || e.gateUnavailable || e.issue?.state === 'CLOSED' || checkedAttempt(e, verdict),
      'Missing or invalid checked RCA attempt', EXIT.malformed);
    const noGate = reason => ({ route: 'noop', reason, gateUnavailable: reason });
    const { retainedInput, ...result } = { identity, verdict, retainedInput: undefined,
      ...(e.gateUnavailable ? noGate(e.gateUnavailable) : pending?.done ? { route: 'noop' } :
      pending ? { route: pending.action === 'enroll_credential' ? 'requeue' : pending.action, reason: pending.reason } : decision(c, e, verdict, cause, work)) };
    if (result.route === 'fix_pr') {
      const fix = readJson(join(work, 'checkout.json'));
      requireThat(fix?.path === join(work, 'checkout') && fix.repo === cause.owner && oid.test(fix.baseCommit), 'Missing isolated fix checkout');
      const head = cleanHead(fix.path);
      if (!pending?.fixPr) {
        const gate = resolveFixGate(owningLane(e, fix.repo), fix.path);
        if (!gate) {
          const reason = missingFixGate(fix.repo);
          atomicWrite(join(work, 'decision-packet.txt'), packet(c, e, verdict, reason));
          console.error(reason);
          if (c.config.laneFile && c.issue) {
            writeJson(plan, { ...result, ...noGate(reason) });
            return emit({ route: 'noop' });
          }
          e.fixGateUnavailable = reason;
          writeEvidence(evidence, e);
          const reviewed = decision(c, e, verdict, cause, work);
          writeJson(plan, { ...result, ...reviewed });
          return emit({ route: reviewed.route });
        }
        const branch = git(fix.path, ['branch', '--show-current']);
        requireThat(head !== fix.baseCommit && id(branch) && branch.startsWith('rca-'), 'Expected a committed fix on an RCA branch');
        git(fix.path, ['merge-base', '--is-ancestor', fix.baseCommit, head]);
        runFixGate(gate, c, work, fix, head, branch);
      }
      const diff = git(fix.path, ['diff', '--no-ext-diff', fix.baseCommit, head, '--']);
      writeFileSync(join(work, 'qa-input.txt'), `Commit: ${head}\nGate evidence: gate-result.json and gate.log\n\n${diff}\n`);
    }
    writeJson(plan, result);
    if (result.route === 'rereview_retained') {
      const { path, digest, outcome } = retainedInput ?? retainedReport(c, work);
      writeJson(join(work, 'retained-input.json'), { path, digest, outcome });
    }
    return emit({ route: result.route });
  }
  const action = cmd === 'verify' ? 'fix_pr' : cmd.replaceAll('-', '_');
  requireThat(saved?.identity === identity && saved.route === action, 'RCA action does not match the plan');
  if (cmd === 'verify') {
    const path = jobPath(c);
    const { cause } = readJson(path);
    return void withCause(c, cause, () => processJob(c, readJson(path), { phase: 'verify' }));
  }
  return void apply(c, e, saved.verdict, work);
}
