import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { gitRun } from './delivery.mjs';
import { publicationRelease } from './kit-admission.mjs';
import { oid } from './lane.mjs';
import { auditLaneNotices } from './notice-audit.mjs';
import { directory, EXIT, KitError, lstat, options, pin, requireThat, run, text, withTemporaryDaguHome } from './runtime.mjs';

const vendor = '.dagu/vendor/workflow-kit';
const a4sRepo = 'pablontiv/a4s';
const a4sMain = 'refs/remotes/origin/main';

export function packageGit(root, index = undefined) {
  return (args, input = undefined) => run('git', ['-c', 'core.fsmonitor=false', '-C', root, ...args], {
    input, stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
      ...(index ? { GIT_INDEX_FILE: index } : {}) },
  });
}

function checkCandidate(root, expected, env) {
  const fail = message => { throw new KitError(EXIT.reject, message); };
  const file = path => join(root, path);
  const notices = auditLaneNotices(root);
  if (!notices.ok) fail(notices.violations.map(({ file, line, reason }) => `${file}:${line}: ${reason}`).join('\n'));
  function check(program, args) {
    console.log('==>', program, ...args);
    const result = run(program, args, { cwd: root, env, stdio: ['ignore', 'inherit', 'inherit'] });
    if (result.status !== 0) fail(`${program} failed (${result.status})`);
  }
  function walk(dir, skip = new Set()) {
    const files = [];
    for (const name of readdirSync(file(dir)).sort()) {
      if (skip.has(name)) continue;
      const path = join(dir, name);
      const stat = lstat(file(path));
      if (stat.isDirectory()) files.push(...walk(path));
      else if (stat.isFile()) files.push(path);
      else fail(`Not a regular file or directory: ${path}`);
    }
    return files;
  }
  for (const dir of ['.dagu', '.dagu/vendor', vendor]) {
    if (!lstat(file(dir))?.isDirectory()) fail(`Missing or symlinked directory: ${dir}`);
  }
  const files = walk(vendor);
  const version = `${vendor}/VERSION`;
  const manifest = `${vendor}/SHA256SUMS`;
  const lane = '.dagu/lane.env';
  if (!lstat(file(lane))?.isFile()) fail('Missing or symlinked .dagu/lane.env');
  const laneEnv = readFileSync(file(lane), 'utf8');
  // Read KIT_VERSION exactly as .dagu/gate.sh does: one raw, unquoted line.
  const pins = laneEnv.split('\n').filter(line => line.startsWith('KIT_VERSION='));
  if (pins.length !== 1) fail('.dagu/lane.env must set KIT_VERSION exactly once');
  const KIT_VERSION = pins[0].slice('KIT_VERSION='.length);
  if (!pin.test(KIT_VERSION)) fail('Invalid KIT_VERSION in .dagu/lane.env');
  if (expected && KIT_VERSION !== expected) fail('Candidate KIT_VERSION does not match the trusted pin');

  const hooks = ['.dagu/hooks/gate-code.sh'];
  // Use the delivery engine's dotenv semantics without loading host paths.
  if (parseEnv(laneEnv).EXPERIMENT_INLINE === 'true') hooks.push('.dagu/hooks/experiment.sh');
  for (const hook of hooks) {
    if (!lstat(file('.dagu/hooks'))?.isDirectory() || !lstat(file(hook))?.isFile()) {
      fail(`Required lane hook must be a regular non-symlink file: ${hook}`);
    }
  }

  if (!files.includes(version) || readFileSync(file(version), 'utf8') !== `${KIT_VERSION}\n`) {
    fail('workflow-kit VERSION does not match .dagu/lane.env KIT_VERSION');
  }
  if (!files.includes(manifest)) fail('Missing workflow-kit SHA256SUMS');
  const entries = readFileSync(file(manifest), 'utf8').trimEnd().split('\n').map(line => {
    const match = /^[a-f0-9]{64}  (\.dagu\/vendor\/workflow-kit\/[A-Za-z0-9_./-]+)$/.exec(line);
    if (!match) fail('Malformed workflow-kit SHA256SUMS entry');
    return match[1];
  });
  const required = ['VERSION', 'cli.mjs', 'bin/pi'].map(path => `${vendor}/${path}`);
  const listed = new Set(entries);
  if (!required.every(path => listed.has(path)) || entries.length !== listed.size ||
      listed.has(manifest) || files.length !== listed.size + 1 || files.some(path => path !== manifest && !listed.has(path))) {
    fail('workflow-kit SHA256SUMS must cover the entire vendor tree');
  }
  check('sha256sum', ['-c', manifest]);
  // A byte manifest cannot catch a lost executable bit on the Pi shim.
  if (!(lstat(file(`${vendor}/bin/pi`)).mode & 0o111)) fail('Vendored bin/pi is not executable');

  const scripts = walk('.dagu', new Set(['state', 'worktrees']));
  for (const path of scripts) {
    if (path.endsWith('.sh') || /^\.dagu\/(?:bin|vendor\/workflow-kit\/bin)\//.test(path)) check('bash', ['-n', path]);
    if (/\.[cm]?js$/.test(path)) check(process.execPath, ['--check', path]);
  }
  for (const test of scripts.filter(path => path.startsWith('.dagu/tests/'))) {
    if (test.endsWith('.sh')) check('bash', [test]);
    else if (/\.[cm]?js$/.test(test)) check(process.execPath, ['--test', test]);
    else if (lstat(file(test)).mode & 0o111) check(`./${test}`, []);
  }
  const dags = scripts.filter(path => /^\.dagu\/[^/]+\.ya?ml$/.test(path) && !/\.test\.ya?ml$/.test(path));
  for (const dag of dags) {
    check('dagu', ['validate', dag]);
    check('dagu', ['dry', dag]);
    if (['yaml', 'yml'].some(ext => scripts.includes(dag.replace(/\.ya?ml$/, `.test.${ext}`)))) check('dagu', ['test', dag]);
  }
}

// The delivery engine supplies the lane identity from its frozen config. For
// direct invocations, recognize the canonical A4S origin (HTTPS or SSH).
export function isA4sLane(root, laneRepo = undefined) {
  if (laneRepo !== undefined) return laneRepo.toLowerCase() === a4sRepo;
  const origin = packageGit(root)(['config', '--local', '--get', 'remote.origin.url']);
  return origin.status === 0 && /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)pablontiv\/a4s(?:\.git)?\/?$/i.test(origin.stdout.toString('utf8').trim());
}

function pinnedPackageMismatch(root, base, laneRepo, source, publication) {
  const pins = readFileSync(join(root, '.dagu/lane.env'), 'utf8').split('\n').filter(line => line.startsWith('KIT_VERSION='));
  const candidate = pins.length === 1 ? pins[0].slice('KIT_VERSION='.length) : '';
  if (!pin.test(candidate)) return 'Invalid KIT_VERSION in .dagu/lane.env';
  const sha = candidate.slice('a4s@'.length);
  const a4s = isA4sLane(root, laneRepo);
  if (a4s && !source) {
    return comparePackage(root, packageGit(root), sha, base, `the base ${base}`, false);
  }
  const scratch = mkdtempSync(join(tmpdir(), 'workflow-kit-package-'));
  try {
    const git = packageGit(scratch);
    requireThat(git(['init', '--bare', '--object-format=sha1']).status === 0, 'Could not initialize temporary A4S repository', EXIT.unavailable);
    // Only trusted inputs choose the source/ref; never fetch the candidate pin.
    // Use a scratch object store because applying lane patches can write blobs.
    const ref = source ? 'refs/workflow-kit/approved-publication' : a4sMain;
    const fetch = gitRun(scratch, ['fetch', '--no-tags', '--no-auto-maintenance', '--', source ?? `https://github.com/${a4sRepo}.git`,
      `${publication ?? 'refs/heads/main'}:${ref}`], { stdio: ['ignore', 'pipe', 'pipe'] });
    requireThat(fetch.status === 0, source ? 'Could not read the approved staged workflow-kit publication' :
      `Could not fetch A4S main: ${fetch.stderr.toString('utf8').trim()}`, EXIT.unavailable);
    if (source && publicationRelease(scratch, publication).sha !== sha) return 'Candidate pin differs from the approved staged release';
    return comparePackage(root, git, sha, ref, source ? 'the approved staged publication' : 'A4S main', !a4s);
  } finally {
    try { rmSync(scratch, { recursive: true, force: true }); }
    catch (error) {
      console.warn(`workflow-kit dagu-gate: could not clean up temporary A4S repository ${scratch}: ${error.message}`);
    }
  }
}

function comparePackage(root, git, sha, ref, refLabel, applyLanePatches) {
  if (git(['cat-file', '-t', sha]).stdout.toString('utf8').trim() !== 'commit' ||
      git(['merge-base', '--is-ancestor', sha, ref]).status !== 0) {
    return `Pinned commit ${sha} is not reachable from ${refLabel}`;
  }
  const source = 'packages/workflow-kit';
  const tree = git(['ls-tree', '-r', '-z', '--full-tree', sha, '--', `${source}/cli.mjs`, `${source}/bin`, `${source}/lib`]);
  if (tree.status !== 0) return `Could not read ${source} at ${sha}`;
  const expected = new Map();
  for (const entry of tree.stdout.toString('utf8').split('\0').filter(Boolean)) {
    const match = /^(100644|100755) blob ([0-9a-f]{40})\t(.+)$/.exec(entry);
    if (!match) return `Unsupported entry in ${source} at ${sha}: ${entry}`;
    expected.set(match[3].slice(source.length + 1), { mode: match[1], blob: match[2] });
  }
  if (!expected.has('cli.mjs') || !expected.has('bin/pi')) return `No workflow-kit distribution in ${source} at ${sha}`;
  if (applyLanePatches) {
    const mismatch = patchExpectedPackage(root, git, expected);
    if (mismatch) return mismatch;
  }
  const vendorRoot = join(root, vendor);
  const walk = (dir, prefix = '') => readdirSync(dir).sort().flatMap(name => {
    const stat = lstat(join(dir, name));
    return stat?.isDirectory() ? walk(join(dir, name), `${prefix}${name}/`) : [`${prefix}${name}`];
  });
  const copies = walk(vendorRoot).filter(path => path !== 'VERSION' && path !== 'SHA256SUMS');
  if (copies.length !== expected.size || copies.some(path => !expected.has(path))) return `Vendored kit and ${source} at ${sha} have different file sets`;
  for (const path of copies) {
    const stat = lstat(join(vendorRoot, path));
    if (!stat?.isFile()) return `Not a regular file: .dagu/vendor/workflow-kit/${path}`;
    const bytes = readFileSync(join(vendorRoot, path));
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    const { mode, blob: want } = /** @type {{mode: string, blob: string}} */ (expected.get(path));
    if (blob !== want || (mode === '100755') !== Boolean(stat.mode & 0o111)) return `Vendored kit differs from ${source} at ${sha}: ${path}`;
  }
  return '';
}

export function patchExpectedPackage(root, git, expected) {
  const dir = join(root, '.dagu/vendor');
  const patches = (lstat(dir) ? readdirSync(dir) : []).filter(name => /^workflow-kit-.*\.patch$/.test(name)).sort();
  if (!patches.length) return '';
  // Apply in the scratch index, not in either checkout. The gate verifies
  // the generated VERSION and SHA256SUMS separately from the runtime files.
  const index = [...expected].map(([path, { mode, blob }]) => `${mode} ${blob}\t${vendor}/${path}\0`).join('');
  requireThat(git(['update-index', '-z', '--index-info'], index).status === 0, 'Could not stage pinned workflow-kit files', EXIT.unavailable);
  for (const name of patches) {
    const path = join(dir, name);
    const patch = git(['apply', '--cached', '--whitespace=nowarn', `--exclude=${vendor}/VERSION`,
      `--exclude=${vendor}/SHA256SUMS`, `--include=${vendor}/**`, '--', path]);
    if (patch.status !== 0) return `Could not apply workflow-kit patch ${name}: ${patch.stderr.toString('utf8').trim()}`;
  }
  const staged = git(['ls-files', '--stage', '-z']);
  requireThat(staged.status === 0, 'Could not read patched workflow-kit files', EXIT.unavailable);
  expected.clear();
  for (const entry of staged.stdout.toString('utf8').split('\0').filter(Boolean)) {
    const match = /^(100644|100755) ([0-9a-f]{40}) 0\t(.+)$/.exec(entry);
    if (!match || !match[3].startsWith(`${vendor}/`)) return `Unsupported entry in patched workflow-kit: ${entry}`;
    expected.set(match[3].slice(vendor.length + 1), { mode: match[1], blob: match[2] });
  }
  return '';
}

export function daguGate(args) {
  const { values } = options(args, { repo: { type: 'string' }, version: { type: 'string' }, base: { type: 'string' }, 'lane-repo': { type: 'string' },
    'verify-package': { type: 'boolean' }, 'allow-kit-upgrade': { type: 'boolean' },
    'release-source': { type: 'string' }, 'release-publication': { type: 'string' } });
  const root = resolve(values.repo ?? process.cwd());
  const version = values.version ?? process.env.A4S_WORKFLOW_KIT_VERSION;
  requireThat(typeof version === 'string' && pin.test(version), 'dagu-gate [--repo DIR] --version a4s@SHA (or A4S_WORKFLOW_KIT_VERSION) [--verify-package --base REF [--lane-repo OWNER/REPO]]');
  requireThat(!values['allow-kit-upgrade'] || values['verify-package'], '--allow-kit-upgrade requires --verify-package');
  requireThat(!values['verify-package'] || text(values.base), '--verify-package requires --base');
  const source = values['release-source'];
  const publication = values['release-publication'];
  requireThat(source === undefined && publication === undefined ||
    source && isAbsolute(source) && publication && oid.test(publication) && values['verify-package'],
  'Staged release verification requires an absolute --release-source, full --release-publication and --verify-package');
  directory(root);
  try {
    withTemporaryDaguHome(env => checkCandidate(root, values['allow-kit-upgrade'] && !source ? '' : version, env));
    if (values['verify-package']) {
      const mismatch = pinnedPackageMismatch(root, /** @type {string} */ (values.base), values['lane-repo'], source, publication);
      if (mismatch) throw new KitError(EXIT.reject, mismatch);
    }
  } catch (error) {
    console.error(`workflow-kit dagu-gate: ${error.message}`);
    return error.status === EXIT.reject ? EXIT.reject : EXIT.unavailable;
  }
  return EXIT.pass;
}
