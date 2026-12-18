import { checked, EXIT, options, positive, repoSlug, requireThat, text } from './runtime.mjs';
import { coolingDown } from './infra-cooldown.mjs';
import { issueShapeErrors } from './issue-shape.mjs';
import { upgradeAdmission, upgradeLabel } from './kit-admission.mjs';

export const POLICY_VERSION = 1;
const query = includeBody => `query($owner: String!, $repo: String!, $endCursor: String) {
  repository(owner: $owner, name: $repo) {
    nameWithOwner
    issues(first: 100, states: OPEN, after: $endCursor) {
      totalCount pageInfo { hasNextPage endCursor }
      nodes {
        id number state${includeBody ? ' body' : ''}
        issueDependenciesSummary { blockedBy }
        labels(first: 100) { totalCount pageInfo { hasNextPage endCursor } nodes { name } }
        issueFieldValues(first: 100) {
          totalCount pageInfo { hasNextPage endCursor }
          nodes { __typename ... on IssueFieldSingleSelectValue {
            name field { ... on IssueFieldSingleSelect { name } }
          } }
        }
      }
    }
  }
}`;
const count = value => Number.isSafeInteger(value) && value >= 0;
const unique = values => new Set(values).size === values.length;
const lower = value => value.replace(/[A-Z]/g, letter => letter.toLowerCase());
const integrity = (condition, problem) => requireThat(condition, `GitHub issue census: ${problem}`, EXIT.transient);
const rank = priority => {
  const i = ['urgent', 'high', 'medium', 'low'].indexOf(priority);
  return i === -1 ? 4 : i;
};

function page(connection) {
  integrity(count(connection?.totalCount) && Array.isArray(connection.nodes) &&
    typeof connection.pageInfo?.hasNextPage === 'boolean' &&
    (connection.nodes.length ? text(connection.pageInfo.endCursor) : connection.pageInfo.endCursor === null),
  'malformed connection');
  return connection;
}
function complete(connection) {
  const { nodes, totalCount, pageInfo } = page(connection);
  // Nested pagination is not safe to assume complete: fail rather than use a
  // partial label or Priority list (including on ineligible issues).
  integrity(!pageInfo.hasNextPage && nodes.length === totalCount, 'incomplete labels or Planning values');
  return nodes;
}

/** @param {(release: {source: string, publication: string, version: string}) => void} [onUpgrade] */
export function chooseIssue(pages, repo, mode, explicit, cooldownState = undefined, upgradeDir = undefined, onUpgrade = undefined) {
  integrity(Array.isArray(pages) && pages.length > 0, 'missing pages');
  let total;
  const cursors = new Set();
  const issues = pages.flatMap((response, index) => {
    const repository = response?.data?.repository;
    integrity(repository && (!Object.hasOwn(response, 'errors') ||
      (Array.isArray(response.errors) && response.errors.length === 0)) &&
      text(repository.nameWithOwner) && lower(repository.nameWithOwner) === lower(repo), 'GraphQL error or repository mismatch');
    const { nodes, totalCount, pageInfo } = page(repository.issues);
    const { endCursor, hasNextPage } = pageInfo;
    integrity(hasNextPage === (index < pages.length - 1) && (pages.length === 1 || nodes.length > 0) &&
      !cursors.has(endCursor) && (total === undefined || total === totalCount), 'inconsistent pagination');
    total = totalCount;
    cursors.add(endCursor);
    return nodes;
  });
  integrity(issues.length === total, 'incorrect issue count');
  const validated = issues.map(issue => {
    integrity(text(issue?.id) && count(issue.number) && issue.number > 0 && issue.state === 'OPEN' &&
      count(issue.issueDependenciesSummary?.blockedBy), 'malformed open issue');
    const labels = complete(issue.labels).map(label => label?.name);
    integrity(labels.every(text) && unique(labels), 'invalid or duplicate labels');
    const values = complete(issue.issueFieldValues);
    integrity(values.every(value => text(value?.__typename)), 'invalid Planning field type');
    const selects = new Map();
    for (const value of values.filter(value => value.__typename === 'IssueFieldSingleSelectValue')) {
      integrity(text(value.field?.name) && text(value.name), 'invalid single-select value');
      const name = lower(value.field.name);
      integrity(!selects.has(name), 'duplicate Planning field');
      selects.set(name, lower(value.name));
    }
    return { id: issue.id, number: issue.number, blockedBy: issue.issueDependenciesSummary.blockedBy,
      labels, body: issue.body, priority: selects.get('priority') };
  });
  integrity(unique(validated.map(issue => issue.id)) && unique(validated.map(issue => issue.number)), 'duplicate issue identity');
  const experiment = mode === 'experiment';
  const hold = !experiment && validated.some(issue => issue.priority === 'urgent');
  return validated.filter(({ labels, blockedBy, number, priority }) => blockedBy === 0 &&
    !labels.includes('blocked') && !labels.includes('deferred') && labels.includes('experiment') === experiment &&
    (!hold || priority === 'urgent') && (!explicit || String(number) === explicit))
    .sort((a, b) => rank(a.priority) - rank(b.priority) || a.number - b.number)
    .find(({ number, labels, body }) => {
      if (experiment) return !labels.includes(upgradeLabel);
      if (cooldownState && coolingDown(cooldownState, number)) return false;
      if (!labels.includes(upgradeLabel)) return true;
      const result = upgradeAdmission(upgradeDir, repo, number, body);
      if (result.hold) {
        console.error(`workflow-kit: holding ${repo}#${number}: ${result.hold}`);
        return false;
      }
      onUpgrade?.(result.release);
      return true;
    })?.number;
}

export function select(args) {
  if (args.length === 1 && args[0] === '--kit-upgrade-version') {
    process.stdout.write('1\n');
    return;
  }
  if (args.length === 1 && args[0] === '--policy-version') {
    process.stdout.write(`${POLICY_VERSION}\n`);
    return;
  }
  const { values, positionals } = options(args, { mode: { type: 'string' }, repo: { type: 'string' },
    'cooldown-state': { type: 'string' } }, true);
  const mode = values.mode ?? 'delivery';
  const repo = values.repo ?? process.env.GH_REPO;
  const [issue] = positionals;
  requireThat((mode === 'delivery' || mode === 'experiment') && typeof repo === 'string' && repoSlug.test(repo) &&
    positionals.length <= 1 && (!issue || positive.test(issue)),
  'select [--mode delivery|experiment] [--repo OWNER/REPO (or GH_REPO)] [ISSUE]');
  const selected = findIssue(repo, mode, issue || undefined, values['cooldown-state']);
  if (selected !== undefined) process.stdout.write(`${selected}\n`);
}

/**
 * @param {string} repo @param {string} mode @param {string} [issue] @param {string} [cooldownState]
 * @param {() => void} [onInvalidShape]
 * @param {string} [upgradeDir]
 * @param {(release: {source: string, publication: string, version: string}) => void} [onUpgrade]
 */
export function findIssue(repo, mode, issue, cooldownState, onInvalidShape, upgradeDir = process.env.KIT_UPGRADE_DIR, onUpgrade) {
  const [owner, name] = repo.split('/');
  const output = checked('gh', ['api', 'graphql', '--hostname', 'github.com', '--paginate', '--slurp',
    '-f', `owner=${owner}`, '-f', `repo=${name}`, '-f', `query=${query(mode === 'delivery')}`], EXIT.transient,
  { env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
  let pages;
  try { pages = JSON.parse(output); } catch { integrity(false, 'invalid JSON'); }
  const selected = chooseIssue(pages, repo, mode, issue, cooldownState, upgradeDir, onUpgrade);
  // Routine body shape is advisory; the publication marker is only for upgrades.
  if (onInvalidShape && pages.some(({ data }) => data.repository.issues.nodes.some(({ body }) =>
    (typeof body === 'string' || body === null) && issueShapeErrors(body ?? '').length))) onInvalidShape();
  return selected;
}
