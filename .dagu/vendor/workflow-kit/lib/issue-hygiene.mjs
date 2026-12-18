import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { issueBodyLimit, issueShapeErrors } from './issue-shape.mjs';
import { emit, json, loadLane, readFile, readJson, writeJson } from './lane.mjs';
import { checked, directory, EXIT, identifier, locked, lstat, options, requireThat, text } from './runtime.mjs';

const issueCreate = fileURLToPath(new URL('../../factory/src/issue-create.mjs', import.meta.url));
const issueUrl = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*$/;
const priorities = ['Urgent', 'High', 'Medium', 'Low'];
const ghEnv = { ...process.env, GH_PROMPT_DISABLED: '1' };
const gh = (args, input = undefined, quiet = false) => checked('gh', args, EXIT.transient, { env: ghEnv, input,
  stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', quiet ? 'pipe' : 'inherit'] });
const dagu = args => checked(process.env.DAGU_BIN || process.env.DAGU_EXECUTABLE || 'dagu', ['--context', 'local', ...args], EXIT.transient,
  { stdio: ['ignore', 'pipe', 'pipe'] });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const revision = issue => digest([issue.number, issue.title, issue.body, issue.updatedAt]);
const urlFor = (config, number) => `https://github.com/${config.repo}/issues/${number}`;
const stateDir = config => join(config.state, 'issue-hygiene');
const receiptPath = (config, number) => join(stateDir(config), `${number}.json`);
const receipt = (config, number) => readJson(receiptPath(config, number));
const reserved = (config, number) => [config.state, config.experimentState].some(state =>
  lstat(join(state, 'reservations', String(number))));
const recorded = (record, issue) => record && (record.status === 'applying' || record.revision === revision(issue));

function census(config, quiet = false) {
  const pages = json(gh(['api', '--hostname', 'github.com', '--paginate', '--slurp',
    `repos/${config.repo}/issues?state=open&per_page=100`], undefined, quiet));
  requireThat(Array.isArray(pages) && pages.length && pages.every(Array.isArray), 'Invalid open issue census', EXIT.transient);
  const seen = new Set();
  return pages.flat().flatMap(issue => {
    if (issue?.pull_request) return [];
    requireThat(issue?.state === 'open' && Number.isSafeInteger(issue.number) && issue.number > 0 && !seen.has(issue.number) &&
      text(issue.title) && (issue.body === null || typeof issue.body === 'string') && text(issue.updated_at), 'Malformed open issue', EXIT.transient);
    seen.add(issue.number);
    if (!text(issue.user?.login) || issue.user.type === 'Bot' || /\[bot\]$/i.test(issue.user.login) ||
        (/^dependency dashboard$/i.test(issue.title) && /renovate/i.test(issue.user.login))) return [];
    return [{ number: issue.number, title: issue.title, body: issue.body ?? '', updatedAt: issue.updated_at }];
  });
}

function noTestsRule(config) {
  const path = join(config.root, 'docs', 'constraints.md');
  if (!lstat(path)) return null;
  // Recognize a lane-wide declaration, not mentions of tests in checks or issues.
  const prohibition = /^(?:the (?:repository|repo|lane) has )?no tests(?=$|[.,:]|\s+except\b)|^(?:add no(?: other)?|do not add(?: any)?) test files?(?=$|[.,]|\s+(?:or|except|unless)\b)/i;
  return readFile(path).split(/\r?\n/).map(line => line.trim().replace(/^[-*+]\s+/, ''))
    .find(line => prohibition.test(line)) ?? null;
}

function candidates(config, rule, quiet = false) {
  // Bound each model call, always admitting the first candidate so that a
  // particularly long legacy body can still be rewritten or kept.
  const batch = [];
  let bytes = 0;
  for (const issue of census(config, quiet)) {
    const errors = issueShapeErrors(issue.body);
    if ((!rule && !errors.length) || reserved(config, issue.number) || recorded(receipt(config, issue.number), issue)) continue;
    bytes += Buffer.byteLength(issue.body);
    if (batch.length && (batch.length === 12 || bytes > 128 * 1024)) break;
    batch.push({ ...issue, errors });
  }
  return batch;
}

function keys(obj, ...expected) {
  return obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).length === expected.length &&
    expected.every(key => Object.hasOwn(obj, key));
}
// Targeted hygiene uses the lane's primary state, not the incident's retention root.
const rcaRequestPath = (primaryState, number) => join(primaryState, 'rca', 'hygiene', `${number}.json`);

function parsePlan(snapshot, input) {
  let plan;
  try { plan = JSON.parse(input); } catch { throw new Error('plan.json is not valid JSON'); }
  const numbers = new Set(snapshot.issues.map(issue => issue.number));
  const body = value => text(value) && !issueShapeErrors(value).length;
  requireThat(Array.isArray(plan) && plan.length === numbers.size, 'Expected one plan entry per snapshot issue', 1);
  for (const entry of plan) {
    requireThat(numbers.delete(entry?.number), 'Unexpected or repeated issue number in plan', 1);
    if (snapshot.rcaRequest) requireThat(['keep', 'edit'].includes(entry.action), 'RCA hygiene must preserve the original issue', 1);
    const base = ['number', 'action'];
    if (entry.action === 'edit' && keys(entry, ...base, 'body') && typeof entry.body === 'string') {
      requireThat(entry.body.length <= issueBodyLimit,
        `Invalid edit for #${entry.number}: body has ${entry.body.length} characters; maximum is ${issueBodyLimit}`, 1);
    }
    const valid = entry.action === 'keep' ? keys(entry, ...base) :
      entry.action === 'edit' ? keys(entry, ...base, 'body') && body(entry.body) :
      entry.action === 'close' ? keys(entry, ...base, 'comment') && text(entry.comment) && entry.comment.length <= 2500 :
      entry.action === 'split' && keys(entry, ...base, 'parts') && Array.isArray(entry.parts) && entry.parts.length >= 2 &&
        entry.parts.every(part => keys(part, 'title', 'body') && text(part.title) && part.title.length <= 256 &&
          !/[\r\n\0]/.test(part.title) && body(part.body)) && new Set(entry.parts.map(part => part.title.trim())).size === entry.parts.length;
    requireThat(valid, `Invalid ${['keep', 'edit', 'split', 'close'].includes(entry.action) ? entry.action : 'action'} for #${entry.number}`, 1);
  }
  return plan;
}

const planningQuery = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) { issue(number: $number) {
    url state updatedAt
    labels(first: 100) { totalCount pageInfo { hasNextPage } nodes { name } }
    issueFieldValues(first: 100) { totalCount pageInfo { hasNextPage }
      nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } }
    blockedBy(first: 100) { totalCount pageInfo { hasNextPage } nodes { url } }
    blocking(first: 100) { totalCount pageInfo { hasNextPage } nodes { url } }
  } }
}`;
function planning(config, issue) {
  const [owner, repo] = config.repo.split('/');
  const response = json(gh(['api', 'graphql', '--hostname', 'github.com', '-f', `query=${planningQuery}`,
    '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${issue.number}`]));
  const node = response?.data?.repository?.issue;
  requireThat((response?.errors === undefined || (Array.isArray(response.errors) && !response.errors.length)) &&
    node?.url?.toLowerCase() === urlFor(config, issue.number).toLowerCase() &&
    node.state === 'OPEN' && node.updatedAt === issue.updatedAt, `Split source #${issue.number} changed during preflight`, EXIT.transient);
  const complete = (connection, read) => {
    requireThat(connection?.pageInfo?.hasNextPage === false && Array.isArray(connection.nodes) &&
      connection.nodes.length === connection.totalCount, `Incomplete split metadata for #${issue.number}`, EXIT.transient);
    return connection.nodes.map(read);
  };
  const link = item => {
    requireThat(issueUrl.test(item?.url), `Invalid dependency for #${issue.number}`, EXIT.transient);
    return item.url.toLowerCase();
  };
  const labels = complete(node.labels, label => label?.name);
  requireThat(labels.every(label => text(label) && label === label.trim() && !label.includes(',')), `Invalid label on #${issue.number}`, 1);
  const [priority, ...other] = complete(node.issueFieldValues, value => value).filter(value =>
    value?.field?.name?.toLowerCase() === 'priority').map(value => value.name);
  requireThat(priorities.includes(priority) && !other.length, `Split source #${issue.number} needs one native Priority`, 1);
  const blockedBy = complete(node.blockedBy, link);
  const blocking = complete(node.blocking, link);
  const links = [...blockedBy, ...blocking];
  requireThat(new Set(links).size === links.length && !links.includes(node.url.toLowerCase()),
    `Invalid split graph for #${issue.number}`, EXIT.transient);
  return { labels, priority, blockedBy, blocking };
}

function applyOne(config, entry, metadata, record, save) {
  const url = urlFor(config, entry.number);
  if (entry.action === 'edit') {
    gh(['issue', 'edit', url, '--body-file=-'], entry.body);
  } else if (entry.action === 'close') {
    gh(['issue', 'close', url, '--reason', 'not planned', `--comment=${entry.comment}`]);
  } else if (entry.action === 'split') {
    const inheritedHold = metadata.labels.some(label => label.toLowerCase() === 'blocked');
    const labels = inheritedHold ? metadata.labels : [...metadata.labels, 'blocked'];
    for (const part of entry.parts) {
      // Keep replacements non-selectable until all native links are transferred.
      const created = checked(process.execPath, [issueCreate, '--repo', config.repo, `--title=${part.title}`, '--body-file=-',
        `--priority=${metadata.priority}`, ...labels.map(label => `--label=${label}`),
        ...metadata.blockedBy.map(ref => `--blocked-by=${ref}`)], EXIT.transient,
      { input: part.body, stdio: ['pipe', 'pipe', 'inherit'], env: ghEnv }).trim().toLowerCase();
      requireThat(issueUrl.test(created) && created.startsWith(`https://github.com/${config.repo.toLowerCase()}/issues/`) &&
        created !== url.toLowerCase() && !record.parts.includes(created), 'Unexpected split issue URL');
      record.parts.push(created);
      save();
    }
    for (const target of metadata.blocking) {
      // Add before removing so an open dependent never loses its last blocker.
      gh(['issue', 'edit', target, '--add-blocked-by', record.parts.join(',')]);
      gh(['issue', 'edit', target, '--remove-blocked-by', url]);
    }
    gh(['issue', 'close', url, '--reason', 'not planned', '--comment', `Split into:\n${record.parts.map(part => `- ${part}`).join('\n')}`]);
    if (!inheritedHold) for (const part of record.parts) gh(['issue', 'edit', part, '--remove-label=blocked']);
  }
}

function validatedPlan(work, repo) {
  const snapshot = readJson(join(work, 'snapshot.json'));
  requireThat(Array.isArray(snapshot?.issues) && (repo === undefined || snapshot.repo === repo),
    'Missing or mismatched snapshot', 1);
  let plan;
  try { plan = parsePlan(snapshot, readFile(join(work, 'plan.json'))); }
  catch (error) { requireThat(false, error.message, 1); }
  return { snapshot, plan };
}

function apply(config, work) {
  const { snapshot, plan } = validatedPlan(work, config.repo);
  if (!plan.length) return;
  directory(stateDir(config), { create: true });
  directory(config.experimentState, { create: true });
  // Both reservation allocators take their state directory lock. Keep the
  // reservation recheck and all GitHub writes in the same critical section.
  locked(config.state, () => locked(config.experimentState, () => {
    const saved = new Map(snapshot.issues.map(issue => [issue.number, issue]));
    const current = new Map(census(config).map(issue => [issue.number, issue]));
    const pending = plan.filter(entry => {
      const issue = current.get(entry.number);
      const previous = receipt(config, entry.number);
      const request = snapshot.rcaRequest && readJson(rcaRequestPath(config.state, entry.number));
      return issue && revision(issue) === revision(saved.get(entry.number)) && !reserved(config, entry.number) &&
        (snapshot.rcaRequest ? request?.id === snapshot.rcaRequest.id && !request.result && previous?.status !== 'applying'
          : !recorded(previous, issue));
    });
    const splitUrls = new Set(pending.filter(entry => entry.action === 'split').map(entry => urlFor(config, entry.number).toLowerCase()));
    const sourcePrefix = `https://github.com/${config.repo.toLowerCase()}/issues/`;
    const prepared = pending.flatMap(entry => {
      const metadata = entry.action === 'split' ? planning(config, current.get(entry.number)) : undefined;
      if (metadata?.blocking.some(target => target.startsWith(sourcePrefix) &&
        reserved(config, Number(target.slice(sourcePrefix.length))))) return [];
      // Do not create a replacement that depends on another source about to
      // be split. That dependent gets its own fresh plan after rewiring.
      if (metadata?.blockedBy.some(ref => splitUrls.has(ref))) return [];
      return [{ entry, metadata }];
    });
    for (const { entry, metadata } of prepared) {
      const record = { status: entry.action === 'keep' ? 'kept' : 'applying', revision: revision(current.get(entry.number)),
        action: entry.action, parts: [] };
      const save = () => writeJson(receiptPath(config, entry.number), record);
      save();
      const changed = entry.action !== 'keep' && (!snapshot.rcaRequest || entry.body !== current.get(entry.number).body);
      if (changed) applyOne(config, entry, metadata, record, save);
      record.status = changed ? 'done' : 'kept';
      save();
      if (snapshot.rcaRequest) writeJson(rcaRequestPath(config.state, entry.number), {
        ...snapshot.rcaRequest, result: changed ? 'edit' : 'keep',
      });
    }
  }, true), true);
}

function registration(name) {
  const dags = process.env.DAGU_DAGS_DIR || join(process.env.DAGU_HOME || join(process.env.HOME ?? '', '.dagu'), 'dags');
  const files = ['yaml', 'yml'].map(ext => join(dags, `${name}.${ext}`)).filter(path => lstat(path));
  requireThat(files.length <= 1, `Ambiguous registration for ${name}`);
  return files.length ? realpathSync(files[0]) : undefined;
}

function enqueue(config) {
  const dag = registration('issue-hygiene');
  if (!dag || !lstat(dag)?.isFile()) return false;
  directory(stateDir(config), { create: true });
  locked(join(stateDir(config), 'enqueue.lock'), () => {
    const prefix = `hygiene-${digest(config.name).slice(0, 12)}-`;
    const active = json(dagu(['history', 'issue-hygiene', '--from', '1970-01-01', '--format', 'json', '--status', 'running,queued,waiting']));
    requireThat(Array.isArray(active) && active.every(row => text(row?.dagRunId)), 'Invalid issue hygiene history', EXIT.transient);
    if (active.some(row => row.dagRunId.startsWith(prefix)) || !candidates(config, noTestsRule(config), true).length) return;
    dagu(['enqueue', 'issue-hygiene', '--run-id', `${prefix}${randomUUID()}`, '--labels', `repo=${config.repo}`, '--params', `LANE=${config.name}`]);
  });
  return true;
}

/** @param {ReturnType<typeof loadLane>} config */
export function requestIssueHygiene(config) {
  let reason = 'DAG not registered';
  try {
    if (enqueue(config)) return;
  } catch {
    reason = 'scan or enqueue unavailable';
  }
  console.error(`workflow-kit: skipping issue-hygiene for ${config.repo}: ${reason}`);
}

// A targeted handoff can reach a well-shaped issue that the normal census
// would not select. Run identity is durable even if enqueue loses its response.
export function requestRcaHygiene(c, reason) {
  const path = rcaRequestPath(c.primaryState, c.issue);
  const id = `hygiene-rca-${digest([c.dag, c.runId, c.url]).slice(0, 32)}`;
  const prior = readJson(path);
  if (prior?.id === id) {
    if (prior.result) return prior.result;
    const runs = json(dagu(['history', 'issue-hygiene', '--from', '1970-01-01', '--format', 'json', '--run-id', id]));
    const run = runs.find(row => row.dagRunId === id);
    if (/^(running|queued|waiting|not_started)$/i.test(run?.statusLabel ?? run?.status ?? '')) return;
    requireThat(false, 'Targeted issue hygiene did not confirm an edit');
  }
  requireThat(!prior || prior.result, 'Targeted issue hygiene is already pending for this issue');
  const dag = registration('issue-hygiene') ?? fileURLToPath(new URL('../../factory/dags/issue-hygiene.yaml', import.meta.url));
  directory(dirname(path), { create: true });
  writeJson(path, { id, reason });
  try {
    dagu(['enqueue', dag, '--run-id', id, '--params', `LANE=${c.config.name} ISSUE=${c.issue} RCA_REQUEST=${id}`]);
  } catch (error) {
    // Resolve an uncertain enqueue through the durable run identity on the sweep.
    console.error(`issue-hygiene enqueue: ${error.message}`);
  }
}

export function issueHygiene(args) {
  const { values, positionals: [step, ...extra] } = options(args, { lane: { type: 'string' }, work: { type: 'string' } }, true);
  requireThat(!extra.length && ['collect', 'validate-plan', 'apply', 'enqueue'].includes(step),
    'issue-hygiene collect|validate-plan|apply|enqueue [--lane FILE] [--work DIR]');
  if (step === 'validate-plan') {
    requireThat(text(values.work), 'Missing run artifact directory');
    validatedPlan(resolve(values.work));
    return;
  }
  const lane = process.env.HYGIENE_LANE;
  let file = values.lane;
  if (!file) {
    requireThat(text(lane) && identifier.test(lane), 'Expected a registered lane name');
    const dag = registration(lane);
    requireThat(dag && basename(dirname(dag)) === '.dagu', 'Expected a registered lane-owned DAG');
    file = join(dirname(dag), 'lane.env');
  }
  const config = loadLane(file);
  if (!values.lane) requireThat(config.name === lane && dirname(dirname(file)) === config.root, 'Registered lane identity mismatch');
  if (step === 'enqueue') {
    enqueue(config);
    return;
  }
  requireThat(text(values.work), 'Missing run artifact directory');
  const work = resolve(values.work);
  directory(work, { create: step === 'collect' });
  if (step === 'apply') return apply(config, work);
  const rule = noTestsRule(config);
  const id = process.env.HYGIENE_RCA_REQUEST;
  let issues, rcaRequest, repositoryRules;
  if (id) {
    const number = process.env.HYGIENE_ISSUE;
    requireThat(/^hygiene-rca-[a-f0-9]{32}$/.test(id) && /^[1-9]\d*$/.test(number), 'Invalid RCA hygiene identity');
    rcaRequest = readJson(rcaRequestPath(config.state, number));
    requireThat(rcaRequest?.id === id, 'Missing or mismatched RCA hygiene request');
    const issue = census(config).find(issue => String(issue.number) === number);
    issues = issue && !reserved(config, number) && !rcaRequest.result ? [{ ...issue, errors: issueShapeErrors(issue.body) }] : [];
    repositoryRules = Object.fromEntries(['AGENTS.md', 'docs/constraints.md'].flatMap(path => {
      const file = join(config.root, path);
      return lstat(file) ? [[path, readFile(file).slice(0, 12000)]] : [];
    }));
  } else issues = candidates(config, rule);
  writeJson(join(work, 'snapshot.json'), { repo: config.repo, noTestsRule: rule, issues, rcaRequest, repositoryRules });
  emit({ plan: issues.length ? 'yes' : 'no' });
}
