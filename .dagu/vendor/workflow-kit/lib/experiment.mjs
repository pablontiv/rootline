import { createHash } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { atomicWrite, directory, EXIT, finalLine, KitError, lstat, requireThat, run, withTemporaryDaguHome } from './runtime.mjs';
import { context, emit, readFile, readJson, writeJson } from './lane.mjs';
import { cleanup, commentOnce, holdIssueForRca, hook, infrastructure, issueClose, notifyEscalation, notifyRun, prepareRun, pruneRun, reserve, selectRun, withRun } from './delivery.mjs';
import { readBlock, stageHandoff } from './attempt.mjs';
import { readReport, unsafeText } from './experiment-report.mjs';
import { deliveryRoutes } from './routing.mjs';

const hash = report => createHash('sha256').update(report).digest('hex');
const reasons = new Map([
  ['VERDICT: FAIL evidence', 'Evidence or method does not address the success criterion.'],
  ['VERDICT: FAIL verdict', 'Observations do not support the verdict, or limitations are missing.'],
  ['VERDICT: FAIL privacy', 'The report did not pass public disclosure review.'],
  ['VERDICT: FAIL', 'The independent reviewer rejected the report.'],
]);

export function experiment(args) {
  const c = context(args, 'experiment');
  switch (c.step) {
    case 'prune': return pruneRun(c);
    case 'select': return selectRun(c);
    case 'reserve': return reserve(c);
    case 'prepare': return withRun(c, prepareRun);
    case 'cleanup': return cleanup(c);
    case 'infrastructure': infrastructure(c); return;
    default: return withRun(c, advance);
  }
}

function advance(c) {
  const prepared = readJson(join(c.runState, 'prepared.json'));
  requireThat(prepared, 'Experiment has not been prepared');
  const review = join(c.runState, 'review');
  const runner = join(c.sessions, 'runner');
  directory(review);
  directory(runner);
  const stateFile = join(c.runState, 'experiment.json');
  const reportFile = join(c.runState, 'report.md');
  const state = readJson(stateFile) ?? {};
  const phase = (...allowed) => requireThat(allowed.includes(state.phase), `Experiment cannot ${c.step} from ${state.phase ?? 'prepare'}`);
  function transition(next, updates = {}, output = {}) {
    writeJson(stateFile, { ...state, ...updates, phase: next });
    emit(output);
  }
  function reject(reason, step) {
    return transition('rejected', { reason, step }, { status: 'rejected', verdict: 'exhausted' });
  }
  const artifact = c.values.artifact && resolve(c.values.artifact);
  const response = () => {
    requireThat(artifact, `${c.step} requires --artifact FILE`);
    return readFile(artifact);
  };
  const approved = () => {
    const report = readFile(reportFile);
    requireThat(hash(report) === state.digest, 'Authoritative report bytes changed', EXIT.unavailable);
    return report;
  };
  switch (c.step) {
    case 'render': {
      phase(undefined, 'rendered');
      const models = state.models ?? deliveryRoutes(c.config);
      if (state.phase !== 'rendered') {
        rmSync(join(runner, 'report.md'), { force: true });
        rmSync(join(c.runState, 'harness-block.json'), { force: true });
      }
      const snapshot = readFile(join(c.runState, 'issue.json'));
      const files = { 'issue.json': snapshot };
      stageHandoff(c, prepared.base_commit, runner, 'experiment-runner', 'Run the requested experiment only within lane authorization. Write report.md in the runner session, not the checkout. Start with VERDICT: PASS, FAIL, or INCONCLUSIVE; then Summary:, a blank line, and evidence. Include BINARY EVIDENCE: where the lane requests it.', files);
      const seal = c.config.experimentLiveHost ? ' Include REPORT SHA256: <hex> before your final verdict.' : '';
      stageHandoff(c, prepared.base_commit, review, 'experiment-reviewer', `Independently review the staged report and offline check status. Use flags.txt as a hint, not a verdict; check the whole report for unsafe public disclosure. Never run candidate files on the host. Give VERDICT: PASS, VERDICT: FAIL [evidence|verdict|privacy], or a structured BLOCKED verdict.${seal}`, files);
      return transition('rendered', { models }, { runner_dir: runner, review_dir: review, reviewer_session: join(c.sessions, 'reviewer'),
        runner_model: models.impl_model, reviewer_model: models.qa_model });
    }
    case 'check-report': {
      phase('rendered');
      response();
      const block = readBlock(c, 'run_experiment', artifact);
      if (block) return reject(block.summary, block.step);
      let report;
      try { report = readReport(join(runner, 'report.md'), c.config.reportLimit); }
      catch (error) {
        if (error instanceof KitError && error.status === EXIT.reject) return reject(error.message, 'report schema');
        throw error;
      }
      atomicWrite(reportFile, report);
      atomicWrite(join(review, 'report.md'), report);
      atomicWrite(join(review, 'flags.txt'), `${unsafeText(report) ?? 'none'}\n`);
      return transition('staged', { digest: hash(report), verdict: report.split('\n')[0].slice('VERDICT: '.length) }, { status: 'ready' });
    }
    case 'offline': {
      phase('staged');
      directory(c.path);
      let status = 'skipped';
      let log = '';
      if (lstat(join(c.config.lanePath, 'hooks', 'experiment.sh'))) {
        const result = hook(c, 'experiment', { sandbox: c.config.sandbox === 'sbx', temporaryDaguHome: !c.config.experimentLiveHost });
        requireThat([0, EXIT.reject].includes(result.status), 'Experiment offline hook failed to run', result.status);
        status = result.status === 0 ? 'passed' : 'failed';
        log = result.log;
      } else if (!c.config.experimentLiveHost) {
        const dir = join(c.path, '.dagu');
        const dags = lstat(dir) ? readdirSync(dir).sort().filter(file => /^[^.].*\.ya?ml$/.test(file) && !/\.test\.ya?ml$/.test(file)) : [];
        status = 'passed';
        withTemporaryDaguHome(env => {
          for (const dag of dags) {
            const result = run('dagu', ['validate', `.dagu/${dag}`], { cwd: c.path, env, stdio: ['ignore', 'pipe', 'pipe'] });
            requireThat(![126, 127].includes(result.status), 'Could not run experiment Dagu validation', EXIT.unavailable);
            if (result.status !== 0) status = 'failed';
            log += `${result.stdout}${result.stderr}`;
          }
        });
      }
      atomicWrite(join(c.runState, 'offline.log'), log);
      atomicWrite(join(review, 'offline.txt'), `${status}\n`);
      atomicWrite(join(review, 'report.md'), approved());
      return transition('offline_checked', { offline: status }, { status });
    }
    case 'decide': {
      phase('offline_checked', 'rejected');
      if (state.phase === 'rejected') return emit({ verdict: 'exhausted' });
      const output = response();
      const block = readBlock(c, 'review_report', artifact);
      if (block) return reject(block.summary, block.step);
      const verdict = finalLine(output);
      if (verdict !== 'VERDICT: PASS' || (!c.config.experimentLiveHost && !/^VERDICT: PASS\n?$/.test(output))) {
        return reject(verdict === 'VERDICT: PASS' ? 'Reviewer did not return a single approval line.' :
          reasons.get(verdict) ?? 'Reviewer did not return an accepted verdict line.', 'independent review');
      }
      requireThat(hash(readFile(join(review, 'report.md'))) === state.digest, 'Staged report changed during review', EXIT.unavailable);
      approved();
      if (c.config.experimentLiveHost && !output.split(/\r?\n/).includes(`REPORT SHA256: ${state.digest}`)) {
        return reject('Manual live-host review did not seal the exact staged report bytes.', 'independent review');
      }
      if (state.verdict === 'INCONCLUSIVE') {
        return transition('inconclusive', { reason: 'Approved INCONCLUSIVE experiment routed to RCA', step: 'inconclusive' },
          { verdict: 'INCONCLUSIVE' });
      }
      return transition('approved', {}, { verdict: state.verdict });
    }
    case 'publish': {
      phase('approved', 'published');
      requireThat(['PASS', 'FAIL'].includes(state.verdict), 'Only PASS and FAIL experiment reports can be published');
      const report = approved();
      // An approved report may contain fences; keep all report bytes literal.
      let fenceLength = 4;
      for (const [backticks] of report.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, backticks.length + 1);
      const fence = '`'.repeat(fenceLength);
      commentOnce(c, 'experiment', `Experiment verdict: **${state.verdict}**\n\n${fence}text\n${report}${fence}`);
      issueClose(c);
      return transition('published', {}, { verdict: state.verdict });
    }
    case 'notify': {
      phase('published');
      if (state.verdict !== 'PASS' || state.notified) return;
      const summary = approved().split('\n')[1];
      if (notifyRun(c, 'experiment PASS', `Experiment verdict: PASS\n${summary}\nhttps://github.com/${c.config.repo}/issues/${c.issue}\nOperator decision: whether to file an implementation issue.\n`)) {
        return transition('published', { notified: true }, { notified: true });
      }
      return;
    }
    case 'escalate': {
      phase('rejected', 'inconclusive');
      const releasable = holdIssueForRca(c);
      const detail = `${state.step}: ${state.reason}`;
      const handoff = `${detail}\nRun artifacts: ${c.runState}`;
      if (state.phase === 'inconclusive') {
        commentOnce(c, 'experiment-inconclusive', `Experiment held for root-cause analysis (Dagu run ${c.runId}).\n\n${detail}`);
        notifyEscalation(c, 'experiment inconclusive', handoff, 'inconclusive', releasable);
      } else {
        commentOnce(c, 'experiment-rejected', `Experiment blocked without publishing the draft (Dagu run ${c.runId}).\n\n${detail}`);
        notifyEscalation(c, 'experiment escalation', handoff, state.step, releasable);
      }
      return;
    }
    default: throw new KitError(EXIT.usage, 'Unknown experiment operation');
  }
}
