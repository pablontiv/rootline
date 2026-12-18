import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { EXIT, KitError, positive, requireThat, text } from './runtime.mjs';
import { context, emit, json, oid, readJson, writeJson } from './lane.mjs';
import { gitEnv, infrastructure, withRun } from './delivery.mjs';

const pending = ['EXPECTED', 'PENDING', 'QUEUED', 'IN_PROGRESS', 'REQUESTED', 'WAITING'];
const failed = ['ACTION_REQUIRED', 'CANCELLED', 'FAILURE', 'NEUTRAL', 'SKIPPED', 'STALE', 'STARTUP_FAILURE', 'TIMED_OUT'];
const valid = (condition, message) => requireThat(condition, message, EXIT.transient);

export function checkRollup(rollup, required, acceptSkipped = false, statusContexts = []) {
  valid(Array.isArray(rollup), 'Missing PR check rollup');
  const checks = rollup.map(entry => {
    if (entry?.__typename === 'StatusContext') {
      valid(text(entry.context) && ['SUCCESS', 'EXPECTED', 'PENDING', 'ERROR', 'FAILURE'].includes(entry.state), 'Malformed commit status');
      return { name: entry.context, result: entry.state === 'SUCCESS' ? 'pass' : pending.includes(entry.state) ? 'wait' : 'reject', entry };
    }
    valid(entry?.__typename === 'CheckRun' && text(entry.name) && (entry.status === 'COMPLETED' || pending.includes(entry.status)), 'Malformed check run');
    if (entry.status !== 'COMPLETED') {
      valid(!entry.conclusion, 'Nonterminal check has a conclusion');
      return { name: entry.name, result: 'wait', entry };
    }
    const pass = entry.conclusion === 'SUCCESS' || (acceptSkipped && !required.some(check => check.name === entry.name) && ['SKIPPED', 'NEUTRAL'].includes(entry.conclusion));
    valid(pass || failed.includes(entry.conclusion), 'Unknown check conclusion');
    return { name: entry.name, result: pass ? 'pass' : 'reject', entry };
  });
  return {
    missing: required.filter(({ name }) => !checks.some(check => check.name === name &&
      (!statusContexts.includes(name) || check.entry.__typename === 'StatusContext'))),
    failures: checks.filter(check => check.result === 'reject').map(check => check.entry),
    ready: checks.length > 0 && checks.every(check => check.result === 'pass'),
  };
}

export function requiredChecks(classic, rules, extra) {
  const required = new Map();
  const workflows = [];
  let strict = false;
  function add(name, app) {
    valid(text(name) && (app == null || Number.isSafeInteger(app)) && !(app < -1), 'Malformed protected check');
    const id = app > 0 ? app : null;
    required.set(JSON.stringify([name, id]), { name, app: id });
  }
  if (classic !== null) {
    valid(typeof classic?.strict === 'boolean' && Array.isArray(classic.contexts) && Array.isArray(classic.checks), 'Malformed classic branch protection');
    strict = classic.strict;
    for (const check of classic.checks) add(check?.context, check?.app_id);
    for (const name of classic.contexts) if (!classic.checks.some(check => check.context === name)) add(name, null);
  }
  valid(Array.isArray(rules), 'Missing effective branch rules');
  for (const rule of rules) {
    valid(text(rule?.type), 'Malformed effective branch rule');
    if (rule.type === 'required_status_checks') {
      const p = rule.parameters;
      valid(typeof p?.strict_required_status_checks_policy === 'boolean' && Array.isArray(p.required_status_checks), 'Malformed ruleset status checks');
      strict ||= p.strict_required_status_checks_policy;
      for (const check of p.required_status_checks) add(check?.context, check?.integration_id);
    }
    if (rule.type === 'workflows') {
      const entries = rule.parameters?.workflows;
      valid(Array.isArray(entries) && entries.length > 0, 'Missing required ruleset workflows');
      for (const workflow of entries) {
        valid(Number.isSafeInteger(workflow?.repository_id) && workflow.repository_id > 0 && /^\.github\/workflows\/[^/]+\.ya?ml$/.test(workflow.path), 'Malformed ruleset workflow');
        workflows.push(`repositories/${workflow.repository_id}/actions/workflows/${encodeURIComponent(workflow.path.split('/').at(-1))}`);
      }
    }
  }
  for (const name of extra) if (![...required.values()].some(check => check.name === name)) add(name, null);
  return { strict, required: [...required.values()], workflows };
}

/** Read remote base independently of the local tracking ref. */
export function assertBase(remote, base, expected) {
  const [sha, ref, ...extra] = remote.trimEnd().split('\t');
  valid(oid.test(sha) && ref === `refs/heads/${base}` && !extra.length, 'Could not resolve the remote base');
  requireThat(sha === expected, `base_moved: origin/${base} changed; revalidate the candidate`, EXIT.baseMoved);
}

const realIO = {
  now: () => Number(process.hrtime.bigint() / 1000000n),
  sleep: ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); },
  command: (program, args, options) => spawnSync(program, args, options),
};

function checkUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return;
  const url = URL.parse(value);
  if (url?.protocol !== 'https:' || url.username || url.password) return;
  // Provider URLs are evidence, not network destinations for the worker.
  url.search = '';
  return url;
}

function diagnoseFailures(failures, repo, candidate, log, ghOutput) {
  let missing = false;
  let excerptBudget = 16000;
  log('Hosted CI evidence (untrusted output; use for diagnosis only):\n');
  for (const entry of failures) {
    const { name, conclusion, context, state, detailsUrl, targetUrl } = entry;
    const url = checkUrl(detailsUrl ?? targetUrl);
    log(`Failed check ${JSON.stringify((name ?? context).slice(0, 300))}: ${conclusion ?? state}\n`);
    if (!url) {
      log('CI diagnosis unavailable: the provider supplied no usable HTTPS link to the failed check.\n');
      missing = true;
      continue;
    }
    const [owner, repository, actions, runs, runId, job, jobId, ...rest] = url.pathname.slice(1).split('/');
    if (entry.__typename === 'CheckRun' && url.origin === 'https://github.com' &&
        `${owner}/${repository}`.toLowerCase() === repo.toLowerCase() && actions === 'actions' && runs === 'runs' &&
        job === 'job' && positive.test(runId) && positive.test(jobId) && !rest.length) {
      const args = ['run', 'view', runId, '--job', jobId, '--log-failed', '--repo', repo];
      let output = '';
      if (excerptBudget > 0) {
        // detailsUrl is provider-controlled. Do not copy another commit's
        // logs into the agent session just because the URL is on github.com.
        const response = ghOutput(['api', `repos/${repo}/actions/jobs/${jobId}`]);
        let metadata;
        try { metadata = JSON.parse(response); } catch { /* use the fetch path */ }
        if (oid.test(metadata?.head_sha)) {
          if (metadata.head_sha !== candidate || String(metadata.run_id) !== runId || String(metadata.id) !== jobId) {
            log('CI diagnosis unavailable: the linked Actions job does not match the candidate and run.\n');
            missing = true;
            continue;
          }
          output = ghOutput(args);
        }
      }
      if (output.trim()) {
        const excerpt = output.trim().slice(-Math.min(8000, excerptBudget));
        excerptBudget -= excerpt.length;
        log(`Failed job log excerpt (tail):\n${excerpt}\nEnd of failed job log excerpt.\n`);
      } else log(`CI log excerpt unavailable. Verify the job is for ${candidate}, then run from an authorized checkout or host: gh ${args.join(' ')}\n`);
      log(`GitHub Actions job: ${url.href}\n`);
    } else if (url.origin === 'https://buildkite.com') {
      log(`No Buildkite excerpt was fetched. Buildkite log fetch path: open ${url.href}, select the failed job in the build, then open its Log and read the failing step output.\n`);
    } else {
      log(`Provider log fetch path: open ${url.href}, then open the failed job or step log.\n`);
    }
  }
  log('If provider access is unavailable, ask an authorized operator for the failing step excerpt; do not guess or request credentials.\n');
  requireThat(!missing, 'CI diagnosis unavailable: failed hosted check has no usable log fetch path', EXIT.unavailable);
}

// All network calls, including confirmation, share the same monotonic budget.
// Injection of the clock and transport lets the offline suite advance instantly.
export function land(c, candidate, base, log, io = realIO) {
  const config = c.config;
  requireThat(oid.test(candidate) && oid.test(base), 'Expected validated candidate and base commits');
  const budgetFile = join(c.runState, 'pr-ci-budget.json');
  const priorBudget = readJson(budgetFile);
  const budget = priorBudget?.candidate === candidate && priorBudget?.base === base
    ? priorBudget : { candidate, base, start: io.now() };
  const overall = budget.start + config.waitMs;
  writeJson(budgetFile, budget);
  let registration = budget.registration === undefined ? Infinity : budget.registration + config.registrationMs;
  let registered = budget.registered === true;
  const started = () => registered ? overall : Math.min(overall, registration);
  const checkTime = () => {
    if (io.now() < budget.start || io.now() >= started()) throw new KitError(EXIT.deadline,
      !registered && registration < overall ? 'CI registration deadline expired' : 'CI wait deadline expired');
  };
  const env = { ...gitEnv(), GH_PROMPT_DISABLED: '1' };
  function command(program, args, { cwd = c.path, allowFailure = false } = {}) {
    checkTime();
    // GNU timeout owns the process group, including git's transport children.
    // Poll budgets may be large, so pass seconds rather than a JS timer value.
    const remaining = Math.max(1, Math.ceil(started() - io.now()));
    const result = io.command('timeout', ['--signal=KILL', `${remaining / 1000}s`, program, ...args], {
      cwd, env: { ...env, GIT_CEILING_DIRECTORIES: cwd === c.runState ? dirname(c.runState) : process.env.GIT_CEILING_DIRECTORIES },
      stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    });
    checkTime();
    if ([124, 137].includes(result.status) || result.signal === 'SIGKILL') throw new KitError(EXIT.deadline, 'CI command deadline expired');
    requireThat(!result.error && !result.signal && ![125, 126, 127].includes(result.status), `Could not run ${program}`, EXIT.unavailable);
    if (!allowFailure && result.status !== 0) {
      log(result.stderr);
      throw new KitError(EXIT.transient, `${program} ${args[0]} failed (${result.status})`);
    }
    return result;
  }
  const git = (args, opts) => command('git', ['-c', 'core.hooksPath=/dev/null', ...args], opts).stdout;
  const gh = (args, opts) => command('gh', args, opts);
  const ghJson = args => json(gh(args).stdout);
  const prArgs = (operation, ...args) => ['pr', operation, ...args, '--repo', config.repo];
  const currentBase = () => assertBase(git(['ls-remote', '--exit-code', 'origin', `refs/heads/${config.base}`], undefined), config.base, base);
  const headRef = `refs/heads/${c.branch}`;
  const endpoints = `repos/${config.repo}`;
  const prFile = join(c.runState, 'pr-ci.json');
  const saved = readJson(prFile) ?? {};
  let pr = saved.pr;
  valid(!pr || positive.test(pr), 'Invalid persisted PR number');
  const view = () => ghJson(prArgs('view', String(pr), '--json', 'state,isCrossRepository,baseRefName,headRefName,headRefOid,mergeStateStatus,statusCheckRollup,mergeCommit'));
  function identity(snapshot, head) {
    valid(snapshot?.isCrossRepository === false && snapshot.baseRefName === config.base && snapshot.headRefName === c.branch &&
      oid.test(snapshot.headRefOid) && (!head || snapshot.headRefOid === head), 'PR does not point at the validated branch and head');
  }
  function open(snapshot) {
    requireThat(snapshot.state !== 'CLOSED', 'Delivery PR is CLOSED', EXIT.unavailable);
    valid(snapshot.state === 'OPEN', 'Unexpected PR state');
  }
  function mergeable(snapshot) {
    requireThat(!['DIRTY', 'CONFLICTING'].includes(snapshot.mergeStateStatus), `Delivery PR is ${snapshot.mergeStateStatus}`, EXIT.reject);
    valid(['CLEAN', 'BLOCKED', 'UNKNOWN', 'UNSTABLE', 'HAS_HOOKS', 'BEHIND'].includes(snapshot.mergeStateStatus), 'Unknown PR merge state');
  }
  function confirmed(snapshot) {
    identity(snapshot, candidate);
    valid(snapshot.state === 'MERGED' && oid.test(snapshot.mergeCommit?.oid), 'GitHub did not confirm the squash merge and commit');
    return snapshot.mergeCommit.oid;
  }
  function findPR() {
    const matches = ghJson(prArgs('list', '--head', c.branch, '--base', config.base, '--state', 'all', '--json', 'number,isCrossRepository'));
    valid(Array.isArray(matches) && matches.every(item => Number.isSafeInteger(item?.number) && item.number > 0 && typeof item.isCrossRepository === 'boolean'), 'Malformed PR search result');
    const ours = matches.filter(item => !item.isCrossRepository);
    valid(ours.length <= 1, 'Ambiguous delivery PR');
    return ours[0]?.number;
  }
  requireThat(git(['rev-parse', 'HEAD'], undefined).trim() === candidate && git(['branch', '--show-current'], undefined).trim() === c.branch &&
    !git(['status', '--porcelain', '-z'], undefined), 'Checkout changed after validation', EXIT.reject);
  pr ??= findPR();
  if (pr) {
    const snapshot = view();
    identity(snapshot);
    if (snapshot.state === 'MERGED') return confirmed(snapshot);
    // An old candidate may be DIRTY precisely because it is being corrected.
    // Check the new pushed head's merge state before waiting on it.
    open(snapshot);
    valid([saved.head, saved.pushing, candidate].includes(snapshot.headRefOid), 'PR head changed outside this run');
    currentBase();
    if (snapshot.headRefOid === candidate) mergeable(snapshot);
  } else currentBase();
  git(['merge-base', '--is-ancestor', base, candidate], undefined);
  const classicResponse = gh(['api', `${endpoints}/branches/${encodeURIComponent(config.base)}/protection/required_status_checks`], { allowFailure: true });
  const noClassic = classicResponse.status !== 0 && /\(HTTP 404\)/.test(classicResponse.stderr);
  valid(classicResponse.status === 0 || noClassic, 'Could not read classic branch protection');
  const pages = ghJson(['api', '--paginate', '--slurp', `${endpoints}/rules/branches/${encodeURIComponent(config.base)}?per_page=100`]);
  valid(Array.isArray(pages) && pages.length > 0 && pages.every(Array.isArray), 'Invalid branch rules response');
  const rules = pages.flat();
  requireThat(!rules.some(rule => rule?.type === 'merge_queue'), 'Default delivery requires direct merge, not a merge queue', EXIT.unavailable);
  const policy = requiredChecks(noClassic ? null : json(classicResponse.stdout), rules, config.extra);
  requireThat(!config.requireStrict || policy.strict, 'Lane requires strict up-to-date branch protection', EXIT.unavailable);
  const workflows = new Set([...policy.workflows, ...config.workflows.map(name => `${endpoints}/actions/workflows/${encodeURIComponent(name)}`)]);
  function activeWorkflows() {
    for (const endpoint of workflows) {
      const workflow = ghJson(['api', endpoint]);
      if (/^disabled_/.test(workflow?.state)) throw new KitError(EXIT.unavailable, `Required Actions workflow is disabled: ${endpoint}`);
      valid(workflow?.state === 'active', 'Could not establish required Actions workflow state');
    }
  }
  activeWorkflows();
  // Journal the intended push before it runs; recover an ambiguous response
  // only when the remote branch already points at the identical candidate.
  const remote = git(['ls-remote', 'origin', headRef], undefined).trimEnd();
  const remoteHead = remote ? remote.split('\t')[0] : '';
  valid(!remote || (oid.test(remoteHead) && remote === `${remoteHead}\t${headRef}`), 'Malformed remote head');
  valid(remoteHead === (saved.head ?? '') || (remoteHead === saved.pushing && remoteHead === candidate), 'Remote delivery branch changed outside this run');
  if (remoteHead !== candidate) {
    writeJson(prFile, { ...saved, pr, pushing: candidate });
    git(['push', `--force-with-lease=${headRef}:${remoteHead}`, 'origin', `${candidate}:${headRef}`], undefined);
  }
  writeJson(prFile, { pr, head: candidate });
  if (!pr) {
    const result = gh(prArgs('create', '--base', config.base, '--head', c.branch,
      '--title', `Delivery for issue #${c.issue}`, '--body', `Implements ${config.repo}#${c.issue} via ${config.name} delivery.`), { allowFailure: true });
    if (result.status !== 0) log(result.stderr);
    pr = findPR();
    valid(pr, 'Could not confirm a delivery PR');
    writeJson(prFile, { pr, head: candidate });
  }
  log(`PR https://github.com/${config.repo}/pull/${pr} at ${candidate}\n`);
  if (budget.registration === undefined) {
    budget.registration = io.now();
    writeJson(budgetFile, budget);
    registration = budget.registration + config.registrationMs;
  }
  while (true) {
    const snapshot = view();
    identity(snapshot, candidate);
    if (snapshot.state === 'MERGED') return confirmed(snapshot);
    open(snapshot);
    currentBase();
    mergeable(snapshot);
    const rollup = checkRollup(snapshot.statusCheckRollup, policy.required, config.acceptSkipped, config.statusContexts);
    if (rollup.failures.length) {
      // Optional log reads must not turn a known red check into a wait
      // deadline or restart the CI budget. Fall back to the job's fetch path.
      const diagnosticsDeadline = Math.min(started(), io.now() + 15000);
      diagnoseFailures(rollup.failures, config.repo, candidate, log, args => {
        const remaining = Math.floor(diagnosticsDeadline - io.now());
        if (remaining <= 0) return '';
        const result = io.command('timeout', ['--signal=KILL', `${remaining / 1000}s`, 'gh', ...args], {
          cwd: c.runState, env: { ...env, GIT_CEILING_DIRECTORIES: dirname(c.runState) },
          stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', maxBuffer: 1024 * 1024,
        });
        return result.status === 0 && !result.error ? result.stdout : '';
      });
      throw new KitError(EXIT.reject, 'PR CI rejected the candidate');
    }
    activeWorkflows();
    // Legacy commit statuses don't expose a verifiable app ID in the rollup.
    // For those bindings GitHub's protected CLEAN state enforces the app;
    // for CheckRuns also verify the source on the exact candidate SHA.
    const bound = policy.required.filter(check => check.app && !snapshot.statusCheckRollup.some(entry =>
      entry.__typename === 'StatusContext' && entry.context === check.name));
    let boundReady = true;
    let boundPresent = true;
    if (bound.length) {
      const pages = ghJson(['api', '--paginate', '--slurp', `${endpoints}/commits/${candidate}/check-runs?filter=latest&per_page=100`]);
      valid(Array.isArray(pages) && pages.length > 0 && pages.every(page => Array.isArray(page?.check_runs)), 'Malformed app check-run response');
      const checks = pages.flatMap(page => page.check_runs);
      for (const check of bound) {
        const matches = checks.filter(item => item?.app?.id === check.app && item.name === check.name && item.head_sha === candidate);
        if (!matches.length) boundPresent = false;
        if (!matches.some(item => item.status === 'completed' && item.conclusion === 'success')) boundReady = false;
      }
    }
    // An empty rollup never registers CI, even when GitHub reports CLEAN.
    if (!registered && snapshot.statusCheckRollup.length && !rollup.missing.length && boundPresent) {
      registered = budget.registered = true;
      writeJson(budgetFile, budget);
    }
    if (registered && !rollup.missing.length && boundPresent && boundReady && rollup.ready && snapshot.mergeStateStatus === 'CLEAN') break;
    io.sleep(Math.min(15000, Math.max(0, started() - io.now())));
  }
  currentBase();
  const result = gh(prArgs('merge', String(pr), '--squash', '--delete-branch', '--match-head-commit', candidate), { cwd: c.runState, allowFailure: true });
  if (result.status !== 0) log(result.stderr);
  const snapshot = view(); // exactly one bounded read-back, even on an ambiguous failure
  if (snapshot.state === 'OPEN') currentBase();
  return confirmed(snapshot);
}

export function ciDeadline(c) {
  // The failure handler also handles deadline exits from overrides. Record
  // the alert so it does not send a second one for this run.
  const marker = join(c.runState, 'ci-deadline-alert.json');
  try {
    if (!readJson(marker) && infrastructure(c, 'CI deadline (124)')) writeJson(marker, true);
  } catch (error) {
    console.error(`workflow-kit CI deadline notification: ${error.message}`);
  }
}

export function prCi(args) {
  const c = context(args, 'pr-ci');
  requireThat(c.step === 'land', 'pr-ci land --commit SHA --base-commit SHA');
  return withRun(c, r => {
    try { emit({ commit: land(r, r.values.commit, r.values['base-commit'], log => process.stderr.write(log)) }); }
    catch (error) {
      if (error instanceof KitError && error.status === EXIT.deadline) ciDeadline(r);
      throw error;
    }
  });
}
