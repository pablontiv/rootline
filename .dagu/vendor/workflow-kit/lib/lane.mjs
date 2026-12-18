import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { reportLimit } from './experiment-report.mjs';
import { atomicWrite, directory, EXIT, identifier, lstat, options, positive, repoSlug, requireThat, run, text } from './runtime.mjs';

export const oid = /^[0-9a-f]{40}$/;
export const emit = value => { console.log(JSON.stringify(value)); };
export function readFile(path, limit = 1024 * 1024) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireThat(stat.isFile() && stat.nlink === 1 && stat.size <= limit, 'Expected a bounded single-link regular file', EXIT.unavailable);
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const n = readSync(fd, bytes, size, bytes.length - size, null);
      if (!n) break;
      size += n;
    }
    requireThat(size <= limit, 'File exceeds size limit', EXIT.unavailable);
    return bytes.subarray(0, size).toString('utf8');
  } finally { closeSync(fd); }
}
export function json(value) {
  try { return JSON.parse(value); }
  catch { requireThat(false, 'Invalid JSON response', EXIT.transient); }
}
export const readJson = path => lstat(path) ? json(readFile(path)) : undefined;
export const writeJson = (path, value) => atomicWrite(path, `${JSON.stringify(value)}\n`);

const defaults = {
  BASE: 'main', MAX_ATTEMPTS: '3', SANDBOX_MODE: 'none', CI_REGISTRATION_TIMEOUT: '600', CI_WAIT_TIMEOUT: '1800',
  EXTRA_REQUIRED_CHECKS: '', REQUIRED_STATUS_CONTEXTS: '', REQUIRED_WORKFLOWS: '', REQUIRE_STRICT_STATUS_CHECKS: 'false',
  ACCEPT_SKIPPED_NON_REQUIRED: 'false', EXPERIMENT_INLINE: 'false', INFRA_COOLDOWN: 'true',
  CHECKOUT_MODE: 'standalone', IMPL_MODEL: '', QA_MODEL: '', KIT_VERSION: '', EXPERIMENT_REPAIR: 'false', EXPERIMENT_LIVE_HOST: 'false',
};
export function loadLane(file, overrides = {}) {
  const laneFile = resolve(file);
  const data = parseEnv(readFile(laneFile, 65536));
  /** @type {Record<string, string>} */
  const raw = { ...defaults, ...data, ...overrides };
  for (const key of ['LANE_NAME', 'REPO_ROOT', 'GH_REPO']) requireThat(text(raw[key]), `lane.env requires ${key}`);
  requireThat(identifier.test(raw.LANE_NAME) && isAbsolute(raw.REPO_ROOT) && repoSlug.test(raw.GH_REPO), 'Invalid lane identity');
  const root = resolve(raw.REPO_ROOT);
  directory(root);
  const path = (value, fallback) => resolve(root, value ?? fallback);
  const integer = key => {
    requireThat(positive.test(raw[key]) && Number(raw[key]) <= 2147483647, `Invalid ${key}`);
    return Number(raw[key]);
  };
  const bool = key => {
    requireThat(['true', 'false'].includes(raw[key]), `Invalid ${key}`);
    return raw[key] === 'true';
  };
  const list = key => [...new Set(raw[key].split(/[,\n]/).map(item => item.trim()).filter(Boolean))];
  requireThat(['sbx', 'none'].includes(raw.SANDBOX_MODE), 'Invalid SANDBOX_MODE');
  requireThat(raw.CHECKOUT_MODE === 'standalone' || (raw.CHECKOUT_MODE === 'worktree' && raw.SANDBOX_MODE === 'none'),
    'CHECKOUT_MODE=worktree requires SANDBOX_MODE=none');
  const prefix = raw.BRANCH_PREFIX ?? `${raw.LANE_NAME}/`;
  for (const ref of [raw.BASE, `${prefix}issue-1-run`]) {
    requireThat(text(ref) && !ref.startsWith('-') && run('git', ['check-ref-format', `refs/heads/${ref}`]).status === 0,
      'Invalid BASE or BRANCH_PREFIX');
  }
  const lanePath = path(raw.LANE_PATH, '.dagu');
  const state = path(raw.STATE_DIR, '.dagu/state');
  const experimentState = path(raw.EXPERIMENT_STATE_DIR, join(state, 'experiment'));
  requireThat(experimentState !== state, 'Use distinct delivery and experiment state roots for retention');
  const registrationMs = integer('CI_REGISTRATION_TIMEOUT') * 1000;
  const waitMs = integer('CI_WAIT_TIMEOUT') * 1000;
  const env = { ...raw, REPO_ROOT: root, LANE_PATH: lanePath, STATE_DIR: state, BRANCH_PREFIX: prefix };
  return { env, laneFile, name: raw.LANE_NAME, repo: raw.GH_REPO, root, lanePath, state, experimentState, prefix,
    base: raw.BASE, sandbox: raw.SANDBOX_MODE, checkout: raw.CHECKOUT_MODE, max: integer('MAX_ATTEMPTS'),
    registrationMs, waitMs, extra: [...new Set([...list('EXTRA_REQUIRED_CHECKS'), ...list('REQUIRED_STATUS_CONTEXTS')])],
    statusContexts: list('REQUIRED_STATUS_CONTEXTS'), workflows: list('REQUIRED_WORKFLOWS'), requireStrict: bool('REQUIRE_STRICT_STATUS_CHECKS'),
    acceptSkipped: bool('ACCEPT_SKIPPED_NON_REQUIRED'), inline: bool('EXPERIMENT_INLINE'), repair: bool('EXPERIMENT_REPAIR'),
    experimentLiveHost: bool('EXPERIMENT_LIVE_HOST'),
    infraCooldown: bool('INFRA_COOLDOWN'), reportLimit: reportLimit(raw.EXPERIMENT_REPORT_MAX_BYTES) };
}

export function context(args, mode) {
  const { values, positionals } = options(args, {
    lane: { type: 'string' }, 'run-id': { type: 'string' }, issue: { type: 'string' }, dag: { type: 'string' },
    'attempt-id': { type: 'string' }, artifact: { type: 'string' }, 'base-commit': { type: 'string' },
    commit: { type: 'string' }, stage: { type: 'string' }, 'lane-path': { type: 'string' },
    'max-attempts': { type: 'string' }, 'inline-experiment': { type: 'string' },
  }, true);
  const [step] = positionals;
  requireThat(step && positionals.length === 1, `${mode} STEP [--lane FILE] [--run-id ID] [--issue NUM]`);
  const overrides = Object.fromEntries(Object.entries({ LANE_PATH: values['lane-path'],
    MAX_ATTEMPTS: values['max-attempts'], EXPERIMENT_INLINE: values['inline-experiment'] }).filter(([, value]) => value !== undefined));
  const config = loadLane(values.lane ?? process.env.LANE_ENV ?? '.dagu/lane.env', overrides);
  const experiment = mode === 'experiment';
  const runId = values['run-id'] ?? process.env.RUN_ID;
  const issue = values.issue ?? (step === 'select' ? process.env.REQUESTED_ISSUE : process.env.ISSUE_NUM);
  const dag = values.dag ?? (experiment ? `${config.name}-experiment` : config.name);
  requireThat((step === 'select' || text(runId)) && (!runId || identifier.test(runId)) && identifier.test(dag), 'Invalid run ID or DAG name');
  requireThat(!issue || (positive.test(issue) && Number.isSafeInteger(Number(issue))), 'Invalid issue number');
  const state = experiment ? config.experimentState : config.state;
  const runState = join(state, 'runs', runId ?? '_');
  return { step, values, config, experiment, runId, issue: issue || undefined, dag, state, runState,
    sessions: join(state, 'pi', runId ?? '_'), reservation: join(runState, 'reservation.json') };
}

export function rolePrompt(c, role, purpose, baseAgents) {
  const invariants = readFile(fileURLToPath(new URL('./invariants.md', import.meta.url)));
  return [invariants, baseAgents, roleBrief(c, role, purpose)]
    .filter(section => section?.trim()).join('\n\n');
}

function roleBrief(c, role, purpose) {
  const mode = c.config.sandbox;
  const roles = join(c.config.lanePath, 'roles');
  const hasRoles = directory(roles, { missing: true });
  const specific = join(roles, `${role}.${mode}.md`);
  const fallback = join(roles, `${role}.md`);
  const brief = !hasRoles ? '' : lstat(specific) ? readFile(specific) : lstat(fallback) ? readFile(fallback) : '';
  const profile = role === 'qa' || role === 'experiment' || role.endsWith('reviewer') ? 'agent-ro' : 'agent-dev';
  const isolation = mode === 'sbx'
    ? `You are running in sbx ${profile}. Do not start a nested sandbox; review offline gate evidence instead.`
    : 'Use the checkout and session paths assigned to your role.';
  // Keep the implementer's role brief free of the generated verdict guidance.
  if (role === 'impl') return brief.replaceAll('{{ISOLATION}}', isolation);
  return `${isolation}\n\n${purpose}\n\n${brief.replaceAll('{{ISOLATION}}', isolation)}\n`;
}
