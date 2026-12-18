import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { candidateGate, gateDiff } from './attempt.mjs';
import { git, hook } from './delivery.mjs';
import { freeze } from './freeze.mjs';
import { loadLane, readFile, writeJson } from './lane.mjs';
import { EXIT, lstat, requireThat, run } from './runtime.mjs';

const file = path => lstat(path)?.isFile();
const legacyGate = root => root && ['scripts/gate.sh', '.dagu/gate.sh'].find(path => file(join(root, path)));

export function resolveFixGate(lane, checkout = lane?.root) {
  // A script introduced by the fix cannot replace the owning lane's attempt gate.
  const legacy = (!lane || legacyGate(lane.root)) && legacyGate(checkout);
  if (legacy) return { script: legacy };
  if (!lane) return;
  const dir = join(lane.root, '.dagu');
  const delivery = ['yaml', 'yml'].map(ext => join(dir, `${lane.name}.${ext}`)).find(file);
  const launcher = join(dir, 'attempt-step.sh');
  // Recognize the kit launcher used by the primary delivery DAG, not a gate
  // named in the failed experiment DAG or an arbitrary shell command in YAML.
  if (delivery && file(launcher) && file(join(dir, 'lane.env')) && file(join(dir, 'hooks/gate-code.sh')) &&
      /^[ \t]*run: bash "\$DAGU_DIR\/attempt-step\.sh" gate[ \t]*(?:#.*)?$/m.test(readFile(delivery)) &&
      /vendor\/workflow-kit\/cli\.mjs" attempt /.test(readFile(launcher))) {
    return { lane };
  }
}

export const missingFixGate = repo => `No resolvable delivery gate for ${repo}: expected scripts/gate.sh, .dagu/gate.sh, or the workflow-kit attempt gate with .dagu/hooks/gate-code.sh`;

export function runFixGate(gate, c, work, fix, head, branch) {
  const { path, baseCommit, repo } = fix;
  const log = join(work, 'gate.log');
  const label = gate.script ?? 'workflow-kit attempt gate';
  writeFileSync(log, `Repository: ${repo}\nBase: ${baseCommit}\nCommit: ${head}\nGate: ${label}\n`);
  const append = (_name, data) => writeFileSync(log, data, { flag: 'a' });
  const checkHead = () => requireThat(!git(path, ['status', '--porcelain']) &&
    git(path, ['rev-parse', 'HEAD']).trim() === head && git(path, ['branch', '--show-current']).trim() === branch,
    'Repository gate changed the fix checkout', EXIT.reject);
  const resultFile = join(work, 'gate-result.json');
  const result = { repo, base: baseCommit, head, gate: label, passed: false };
  writeJson(resultFile, result);
  try {
    if (gate.script) {
      const result = run('bash', [join(path, gate.script)], { cwd: path, stdio: ['ignore', 'pipe', 'pipe'] });
      append('gate.log', Buffer.concat([result.stdout, result.stderr]));
      requireThat(result.status === 0, `Repository gate failed (${result.status}); see gate.log`, EXIT.reject);
    } else {
      const frozen = join(work, 'gate-dagu');
      freeze(['--repo', gate.lane.root, '--output', frozen]);
      const config = loadLane(join(frozen, 'lane.env'), { LANE_PATH: frozen });
      const names = git(path, ['diff', '--name-only', '--no-renames', '-z', `${baseCommit}...${head}`]).split('\0').slice(0, -1);
      requireThat(names.length, 'No committed fix changes against the base', EXIT.reject);
      const a = { ...gateDiff(names), base: baseCommit };
      const ctx = { config, state: work, runState: work, sessions: work, path, branch, runId: c.runId, issue: c.issue ?? '' };
      const call = (name, _log) => {
        const phase = name === 'install' ? 'install' : 'gate';
        const result = hook(ctx, name, { phase, required: name === 'gate-code', env: {
          DAGU_DIR: frozen, ATTEMPT_ID: 'rca', ATTEMPT_DIR: work, ARTIFACTS: work,
          CANDIDATE: head, VALIDATED_BASE: baseCommit, TOUCHES_DAGU: String(a.diff.touches_dagu),
          TOUCHES_CODE: String(a.diff.touches_code), HARNESS_ARTIFACT: '',
        } });
        append('gate.log', `\n${name}: exit ${result.status}\n${result.log ?? ''}`);
        requireThat(result.status === 0 || result.status === EXIT.reject, `${name} hook failed; see gate.log`, result.status);
        checkHead();
        return result;
      };
      requireThat(call('install', 'gate.log').status === 0, 'Install hook rejected the fix; see gate.log', EXIT.reject);
      const failed = candidateGate(ctx, a, call, append);
      requireThat(!failed, `${failed} rejected the fix; see gate.log`, EXIT.reject);
    }
    checkHead();
    append('gate.log', '\nResult: PASS\n');
    writeJson(resultFile, { ...result, passed: true });
  } catch (error) {
    append('gate.log', `\nResult: ${error.message}\n`);
    throw error;
  }
}
