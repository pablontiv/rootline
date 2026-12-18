import { rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite, directory, EXIT, finalLine, identifier, KitError, lstat, pin, requireThat, run } from './runtime.mjs';
import { context, emit, oid, readFile, readJson, rolePrompt, writeJson } from './lane.mjs';
import { git, gitRun, hook, requireReservedUpgrade, withRun } from './delivery.mjs';
import { recordHarnessBlock } from './harness-report.mjs';
import { ciDeadline, land } from './pr-ci.mjs';
import { deliveryRoutes } from './routing.mjs';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const logs = ['gate.log', 'diff.md', 'qa.log', 'ci.log', 'experiment.log'];
const requirePhase = (a, phase) => requireThat(a.phase === phase, `Step requires ${phase}; current phase: ${a.phase}`);
const branch = c => git(c.path, ['branch', '--show-current']).trim();
const head = c => git(c.path, ['rev-parse', 'HEAD']).trim();
const dirty = c => git(c.path, ['status', '--porcelain', '-z']).length > 0;
const unchanged = (c, a) => !dirty(c) && head(c) === a.candidate && branch(c) === c.branch;
const verdictCount = response => (response.match(/^[ \t]*VERDICT:/gim) ?? []).length;

export function gateDiff(names) {
  return {
    diff: { valid: true, touches_dagu: names.some(name => name.startsWith('.dagu/')), touches_code: names.some(name => !name.startsWith('.dagu/')) },
    kit: {
      source: names.some(name => /^packages\/workflow-kit\/(?:cli\.mjs$|(?:bin|lib)\/)/.test(name)),
      vendor: names.some(name => name.startsWith('.dagu/vendor/workflow-kit/')),
    },
  };
}

// Delivery and RCA use the same diff routing, without running the attempt lifecycle.
export function candidateGate(c, a, call, append) {
  const codeFailed = a.diff.touches_code && call('gate-code', 'gate.log').status !== 0;
  let daguFailed = false;
  if (a.diff.touches_dagu || a.kit?.source || c.upgrade) {
    // The executable and lane configuration stay frozen, but the trusted
    // candidate pin follows the exact base used to compute the diff.
    let version = c.upgrade?.version;
    if (!c.upgrade) {
      const lane = git(c.path, ['--no-replace-objects', 'show', `${a.base}:.dagu/lane.env`]);
      const pins = lane.split('\n').filter(line => line.startsWith('KIT_VERSION='));
      version = pins[0]?.slice('KIT_VERSION='.length);
      requireThat(pins.length === 1 && version && pin.test(version), 'Invalid KIT_VERSION in validated base', EXIT.unavailable);
    }
    const args = [cli, 'dagu-gate', '--repo', c.path, '--version', version];
    if (a.kit?.vendor || c.upgrade) args.push('--verify-package', '--allow-kit-upgrade', '--base', a.base, '--lane-repo', c.config.repo);
    if (c.upgrade) args.push('--release-source', c.upgrade.source, '--release-publication', c.upgrade.publication);
    const result = run(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    append('gate.log', Buffer.concat([result.stdout, result.stderr]));
    requireThat(result.status === 0 || result.status === EXIT.reject, 'Dagu gate could not run', result.status);
    daguFailed = result.status !== 0;
  }
  return codeFailed && daguFailed ? 'Code and Dagu gates' : codeFailed ? 'Code gate' : daguFailed ? 'Dagu gate' : undefined;
}

export function readBlock(c, step, artifact) {
  const status = recordHarnessBlock({ state: c.config.state, runState: c.runState, runId: c.runId,
    dag: c.dag, issue: Number(c.issue), step, artifact });
  requireThat(status === EXIT.pass, 'Harness reported an environment or tool block', status);
  const block = readJson(join(c.runState, 'harness-block.json'));
  return block?.step === step && block.kind === 'task' ? block : undefined;
}

export function stageHandoff(c, base, dir, role, purpose, files) {
  directory(dir);
  requireThat(oid.test(base), 'Missing or invalid base for Pi handoff', EXIT.unavailable);
  const atBase = args => git(c.path, ['--no-replace-objects', ...args]);
  // Check presence separately so an absent file is optional, but a Git failure is not.
  const mode = atBase(['ls-tree', '--format=%(objectmode)', base, '--', 'AGENTS.md']).trim();
  const baseAgents = mode.startsWith('100') ? atBase(['show', `${base}:AGENTS.md`]) : undefined;
  atomicWrite(join(dir, 'role.md'), rolePrompt(c, role, purpose, baseAgents));
  for (const [name, data] of Object.entries(files)) atomicWrite(join(dir, name), data);
  return dir;
}

export function attempt(args) {
  const c = context(args, 'attempt');
  const id = c.values['attempt-id'] ?? process.env.ATTEMPT_ID;
  requireThat(id && identifier.test(id), 'attempt requires a unique child --attempt-id');
  return withRun(c, r => advance(r, id));
}

function advance(c, id) {
  const prepared = readJson(join(c.runState, 'prepared.json'));
  requireThat(prepared && directory(c.path), 'Run has not been prepared');
  const ledgerFile = join(c.runState, 'attempt-ledger.json');
  const ledger = readJson(ledgerFile) ?? { count: 0, revalidate: false };
  const dir = join(c.runState, 'attempts', id);
  const path = join(dir, 'state.json');
  const put = (name, data) => atomicWrite(join(dir, name), data);
  const append = (name, data) => writeFileSync(join(dir, name), data ?? '', { flag: 'a' });
  const read = name => readFile(join(dir, name), 64 * 1024 * 1024);
  directory(dir, { create: c.step === 'begin' });
  let a = readJson(path);
  const save = () => writeJson(path, a);
  const progress = (phase, output = {}) => { a.phase = phase; save(); emit(output); };
  function reject(stage, summary, detail = '', blocked = false) {
    put('diagnostics', (detail ? `${summary}\n${detail}` : summary).slice(-45000));
    a.rejection = { stage, blocked, summary };
    progress('rejected', { passed: false, validate: false, valid: false, author_experiment: false, repair: false, stage });
    return EXIT.reject;
  }
  const artifact = c.values.artifact && resolve(c.values.artifact);
  const readArtifact = () => {
    requireThat(artifact, `${c.step} requires --artifact FILE`);
    return readFile(artifact);
  };
  const hookEnv = () => ({ ATTEMPT_ID: id, ATTEMPT_DIR: dir, ARTIFACTS: dir, CANDIDATE: a.candidate ?? '', VALIDATED_BASE: a.base ?? '',
    TOUCHES_DAGU: String(Boolean(a.diff?.touches_dagu)), TOUCHES_CODE: String(Boolean(a.diff?.touches_code)), HARNESS_ARTIFACT: artifact ?? '' });
  function call(name, log, extra = {}, phase = c.step) {
    const liveStderr = name === 'experiment' && c.config.repair && phase !== 'plan';
    const result = hook(c, name, { phase, liveStderr, required: name === 'gate-code' || name === 'experiment', env: { ...hookEnv(), ...extra } });
    append(log, result.log);
    requireThat(result.status === 0 || result.status === EXIT.reject, `${name} hook failed`, result.status === EXIT.baseMoved ? EXIT.unavailable : result.status);
    return result;
  }
  const experimentEnv = { REVALIDATE: String(ledger.revalidate) };
  function stageQa() {
    const qa = join(c.sessions, 'qa');
    rmSync(join(qa, 'experiment.sh'), { force: true });
    const files = { 'issue.json': readFile(join(c.runState, 'issue.json')), 'gate.log': read('gate.log'),
      'diff.md': read('diff.md'), 'experiment.log': read('experiment.log') };
    if (c.config.repair && a.experimentPlan !== 'skip' && lstat(join(dir, 'experiment.sh'))) files['experiment.sh'] = read('experiment.sh');
    const qaDir = stageHandoff(c, a.base, qa, 'qa', 'Review the unchanged candidate and private evidence. Finish with VERDICT: PASS, VERDICT: FAIL, or a structured BLOCKED verdict.', files);
    return progress('experiment_checked', { passed: true, repair: false, qa_dir: qaDir });
  }
  if (c.step === 'begin') {
    if (c.upgrade) requireReservedUpgrade(c);
    if (ledger.active === id) {
      requireThat(a?.phase === 'begun' && !ledger.result, 'Attempt has already advanced');
      return emit(a.begin);
    }
    requireThat(!a && (!ledger.active || ledger.result?.outcome === 'retry'), 'Prior attempt is unfinished or terminal');
    const implement = !ledger.revalidate && ledger.count < c.config.max;
    const validate = implement || ledger.revalidate;
    if (ledger.revalidate) requireThat(ledger.models, 'Missing original candidate routing; pause and escalate to Pones', EXIT.unavailable);
    const models = ledger.revalidate ? ledger.models : implement ? deliveryRoutes(c.config) : {};
    const begin = { implement, validate, count: ledger.count, artifacts: dir,
      sandbox_mode: c.config.sandbox, impl_model: '', qa_model: '', ...models };
    for (const log of logs) put(log, '');
    rmSync(join(c.runState, 'harness-block.json'), { force: true });
    if (implement) {
      const issue = readFile(join(c.runState, 'issue.json'));
      const prior = ledger.diagnostics ? `\nPrevious rejection\n${ledger.diagnostics}\n` : '';
      let release = '';
      if (c.upgrade) {
        const command = lstat(join(c.path, '.dagu/vendor/workflow-kit')) ? 'update' : 'install';
        const args = [cli, 'vendor', command, '--target', c.path, '--state', join(c.runState, 'kit-release'),
          '--source', c.upgrade.source, '--publication', c.upgrade.publication, '--lane-repo', c.config.repo];
        // The worker, not the model, reads the initial bundle and stages the
        // candidate. A patch conflict is repairable in the lane, not an outage.
        let staging = '';
        if (ledger.count === 0) {
          const result = run(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
          append('gate.log', Buffer.concat([result.stdout, result.stderr]));
          requireThat(result.status === 0 || result.status === EXIT.reject,
            'Could not stage the authorized kit release; check worker bundle access and lane inputs (see gate.log)', EXIT.unavailable);
          staging = `Initial worker staging: ${(result.status === 0 ? result.stdout : result.stderr).toString('utf8').trim()}\n`;
        }
        release = `\nVerified worker release: ${c.upgrade.version}. Review and commit the staged update. If lane patches need repair, use the same installer after editing the lane patches; do not fetch private sources or substitute another pin.\n${staging}${[process.execPath, ...args].map(value => "'" + value.replaceAll("'", "'\\''") + "'").join(' ')}\n`;
      }
      const brief = `${c.config.repo}#${c.issue} against origin/${c.config.base}.\n\n${issue}${release}\nImplementation attempt ${ledger.count + 1} of ${c.config.max}. Commit the candidate in this checkout.\n${prior}`;
      begin.implementation_dir = stageHandoff(c, prepared.base_commit, join(c.sessions, 'implement'), 'impl', 'Read implementation.md and commit your candidate. Report unavailable prerequisites with a structured BLOCKED verdict.', { 'implementation.md': brief });
    }
    a = { phase: 'begun', begin };
    if (!begin.validate) {
      a.phase = 'rejected';
      a.rejection = { stage: 'budget', blocked: false, summary: ledger.summary ?? 'No implementation attempts remain.' };
      put('diagnostics', ledger.diagnostics ?? a.rejection.summary);
    }
    save();
    writeJson(ledgerFile, { ...ledger, active: id, result: undefined });
    return emit(begin);
  }
  requireThat(a && ledger.active === id, 'Not the active child attempt');
  if (c.step === 'finish') {
    if (ledger.result) return emit(ledger.result);
    requireThat(['rejected', 'base_moved', 'landed'].includes(a.phase), 'Cannot finish before a candidate outcome');
    const count = ledger.count + (a.begin.implement && !a.rejection?.blocked ? 1 : 0);
    const outcome = a.phase === 'landed' ? 'pass' : a.phase === 'base_moved' ? 'retry' : a.rejection.blocked ? 'blocked' : count >= c.config.max ? 'exhausted' : 'retry';
    const result = { outcome, count, commit: a.commit ?? '', stage: a.rejection?.stage ?? a.phase };
    if (c.config.repair && a.phase !== 'base_moved') {
      rmSync(join(c.runState, 'reusable-experiment.sh'), { force: true });
      if (a.phase === 'landed') for (const file of ['prior-experiment.sh', 'prior-experiment.log']) rmSync(join(c.runState, file), { force: true });
    }
    writeJson(ledgerFile, { active: id, count, result, revalidate: a.phase === 'base_moved',
      models: { impl_model: a.begin.impl_model, qa_model: a.begin.qa_model },
      summary: a.rejection?.summary, diagnostics: a.rejection ? read('diagnostics') : undefined });
    return emit(result);
  }
  requireThat(!ledger.result, 'Attempt has already finished');
  switch (c.step) {
    case 'verify-impl': {
      requirePhase(a, 'begun');
      if (a.begin.implement) {
        readArtifact();
        const block = readBlock(c, 'implement', artifact);
        if (block) return reject('harness_blocked', block.summary, '', true);
      }
      return progress('impl_verified', { validate: true });
    }
    case 'inspect': {
      requirePhase(a, 'impl_verified');
      requireThat(branch(c) === c.branch, 'Agent left the reserved branch', EXIT.unavailable);
      if (dirty(c)) return reject('inspect', 'The candidate has uncommitted changes.', git(c.path, ['status', '--porcelain']));
      const ref = `refs/remotes/origin/${c.config.base}`;
      git(c.path, ['fetch', '--no-tags', 'origin', `+refs/heads/${c.config.base}:${ref}`], EXIT.transient);
      a.base = git(c.path, ['rev-parse', '--verify', `${ref}^{commit}`]).trim();
      const ancestor = gitRun(c.path, ['merge-base', '--is-ancestor', a.base, 'HEAD']).status;
      requireThat([0, 1].includes(ancestor), 'Could not check candidate ancestry', EXIT.unavailable);
      if (ancestor === 1) {
        const rebase = gitRun(c.path, ['-c', 'rebase.updateRefs=false', 'rebase', a.base], { stdio: ['ignore', 'pipe', 'pipe'] });
        append('gate.log', Buffer.concat([rebase.stdout, rebase.stderr]));
        if (rebase.status !== 0) {
          requireThat(git(c.path, ['ls-files', '--unmerged', '-z']), 'git rebase failed without a candidate conflict', EXIT.unavailable);
          git(c.path, ['rebase', '--abort']);
          return reject('rebase', `Rebase conflict. Rebase onto origin/${c.config.base}, resolve the conflicts and commit.`, read('gate.log'));
        }
      }
      a.candidate = head(c);
      const paths = gitRun(c.path, ['diff', '--name-only', '--no-renames', '-z', `${a.base}...HEAD`]);
      requireThat(paths.status === 0, 'Could not inspect changed paths', EXIT.unavailable);
      put('paths', paths.stdout);
      const names = paths.stdout.toString('utf8').split('\0').slice(0, -1);
      if (!names.length) return reject('inspect', 'No committed candidate changes against the current base.');
      const patch = git(c.path, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', `${a.base}...HEAD`]);
      put('diff.md', `# Candidate ${a.candidate}\n\nBase ${a.base} (${c.config.base})\n\n\`\`\`\`diff\n${patch}\`\`\`\`\n`);
      Object.assign(a, gateDiff(names));
      return progress('inspected', a.diff);
    }
    case 'install': {
      requirePhase(a, 'inspected');
      const result = call('install', 'gate.log');
      return result.status === EXIT.reject ? reject('install', 'Dependency installation rejected the candidate.', read('gate.log')) :
        progress('installed', { passed: true });
    }
    case 'gate': {
      requirePhase(a, 'installed');
      if (c.upgrade) requireReservedUpgrade(c);
      const gates = candidateGate(c, a, call, append);
      if (gates) return reject('gate', `${gates} rejected the candidate.`, read('gate.log'));
      if (!unchanged(c, a)) return reject('gate', 'Gate changed the validated checkout.', read('gate.log'));
      const authorDir = c.config.inline ? stageHandoff(c, a.base, join(c.sessions, 'experiment_author'), 'experiment',
        'Prepare the inline experiment evidence as instructed by the lane. Report unavailable prerequisites with a structured BLOCKED verdict.', {
          'issue.json': readFile(join(c.runState, 'issue.json')), 'gate.log': read('gate.log'), 'diff.md': read('diff.md'),
        }) : undefined;
      let plan = c.config.inline ? 'author' : 'skip';
      if (c.config.inline && c.config.repair) {
        const result = call('experiment', 'experiment-plan.log', experimentEnv, 'plan');
        plan = result.output.trim();
        requireThat(result.status === 0 && ['author', 'reuse', 'skip'].includes(plan), 'Invalid experiment plan', EXIT.unavailable);
      }
      a.experimentPlan = plan;
      return progress('gated', { passed: true, experiment_inline: c.config.inline,
        author_experiment: plan === 'author', experiment_author_dir: authorDir });
    }
    case 'experiment':
    case 'experiment-retry': {
      const retry = c.step === 'experiment-retry';
      requirePhase(a, retry ? 'experiment_repair' : 'gated');
      if (a.experimentPlan !== 'skip') {
        if (artifact) {
          readArtifact();
          const block = readBlock(c, retry ? 'experiment_repair' : 'experiment_author', artifact);
          if (block) return reject('harness_blocked', block.summary, '', true);
        }
        const result = call('experiment', 'experiment.log', experimentEnv);
        if (!unchanged(c, a)) return reject('experiment', 'Experiment changed the validated checkout.');
        if (result.status === EXIT.reject) {
          if (c.config.repair && !retry) return progress('experiment_repair', { passed: false, repair: true });
          return reject('experiment', 'The sandbox experiment rejected the candidate.', read('experiment.log'));
        }
      }
      return stageQa();
    }
    case 'verify-qa': {
      requirePhase(a, 'experiment_checked');
      const response = readArtifact();
      put('qa.log', response);
      const invalid = 'QA must return exactly one final verdict line (VERDICT: PASS or VERDICT: FAIL).';
      const block = readBlock(c, 'qa', artifact);
      if (block) return reject('harness_blocked', block.summary, '', true);
      if (verdictCount(response) !== 1) return reject('verify-qa', invalid, response);
      const verdict = finalLine(response);
      if (verdict !== 'VERDICT: PASS' && verdict !== 'VERDICT: FAIL') return reject('verify-qa', invalid, response);
      const result = call('qa-verify', 'qa.log', { QA_VERDICT: verdict });
      if (!unchanged(c, a)) return reject('verify-qa', 'The candidate changed during QA verification.', read('qa.log'));
      if (result.status === EXIT.reject) return reject('verify-qa', `QA verification hook vetoed the candidate (${verdict}).`, read('qa.log'));
      const override = finalLine(result.output) === 'VERDICT: PASS' && verdictCount(result.output) === 1;
      if (verdict === 'VERDICT: FAIL' && !override) return reject('verify-qa', 'QA rejected the candidate (VERDICT: FAIL).', read('qa.log'));
      return progress('qa_verified', { passed: true });
    }
    case 'deliver': {
      requirePhase(a, 'qa_verified');
      try {
        requireThat(unchanged(c, a), 'Checkout changed after QA', EXIT.reject);
        if (lstat(join(c.config.lanePath, 'hooks', 'deliver.sh'))) {
          // Overrides own the remote idempotency, base race and landing check.
          // They may have to resume activation after already moving the base.
          const result = hook(c, 'deliver', { env: hookEnv() });
          append('ci.log', result.log);
          requireThat(result.status === 0, 'Custom delivery did not pass', result.status);
          a.commit = finalLine(result.output);
          requireThat(oid.test(a.commit), 'Custom delivery must return a confirmed commit on the final stdout line', EXIT.unavailable);
        } else {
          a.commit = land(c, a.candidate, a.base, message => append('ci.log', message));
        }
        return progress('landed', { commit: a.commit });
      } catch (error) {
        append('ci.log', `\n${error.message}\n`);
        if (error instanceof KitError) {
          if (error.status === EXIT.reject) return reject('deliver', error.message, read('ci.log'));
          if (error.status === EXIT.baseMoved) { progress('base_moved', { base_moved: true }); return EXIT.baseMoved; }
          if (error.status === EXIT.deadline) ciDeadline(c);
        }
        throw error;
      }
    }
    default: throw new KitError(EXIT.usage, 'Unknown attempt operation');
  }
}
