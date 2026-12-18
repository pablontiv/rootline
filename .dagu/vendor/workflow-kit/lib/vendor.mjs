import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';
import { isA4sLane, packageGit, patchExpectedPackage } from './dagu-gate.mjs';
import { distribution, git, vendorPath } from './distribution.mjs';
import { publicationRelease } from './kit-admission.mjs';
import { oid } from './lane.mjs';
import { gitRun } from './delivery.mjs';
import { directory, EXIT, locked, lstat, options, pin, requireThat, text } from './runtime.mjs';

const publication = 'refs/workflow-kit/stable-publication';
const upstream = 'https://github.com/pablontiv/a4s.git';

function selectRelease(state, source, pinnedPublication) {
  const repo = join(state, 'source.git');
  directory(repo, { create: true });
  const local = packageGit(repo);
  requireThat(local(['init', '--quiet', '--bare', '--object-format=sha1']).status === 0,
    'Could not initialize release cache', EXIT.unavailable);
  const cached = local(['show-ref', '--exists', publication]);
  if (cached.status === 2) {
    // This ref is both the selection and its durable retry record. Even if
    // interrupted before reading stable.json, don't fetch a second selection.
    const fetch = gitRun(repo, ['fetch', '--no-tags', '--no-auto-maintenance', '--no-write-fetch-head', '--',
      source, `${pinnedPublication ?? 'refs/heads/main'}:${publication}`]);
    requireThat(fetch.status === 0, 'Could not fetch workflow-kit stable publication', EXIT.unavailable);
  } else {
    requireThat(cached.status === 0, 'Could not read cached stable publication', EXIT.unavailable);
  }
  const selected = git(repo, ['rev-parse', '--verify', publication]).trim();
  requireThat(!pinnedPublication || selected === pinnedPublication, 'Cached publication does not match the requested commit');
  return publicationRelease(repo, selected);
}

function laneDistribution(target, { repo, sha, files }, laneRepo) {
  if (isA4sLane(target, laneRepo)) return distribution(repo, sha, files);
  const scratch = mkdtempSync(join(tmpdir(), 'workflow-kit-patches-'));
  try {
    const git = packageGit(repo, join(scratch, 'index'));
    const expected = new Map(files.map(({ path, blob, mode }) => [path, { blob, mode: `100${mode.toString(8)}` }]));
    const mismatch = patchExpectedPackage(target, git, expected);
    requireThat(!mismatch, mismatch, EXIT.reject);
    const original = new Map(files.map(({ blob, bytes }) => [blob, bytes]));
    const patched = Array.from(expected, ([path, { blob, mode }]) => {
      requireThat(/^[A-Za-z0-9_./-]+$/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..'),
        `Invalid patched workflow-kit path: ${path}`, EXIT.reject);
      const bytes = original.get(blob);
      const fileMode = parseInt(mode.slice(3), 8);
      if (bytes) return { path, bytes, mode: fileMode };
      const result = git(['cat-file', 'blob', blob]);
      requireThat(result.status === 0, `Could not read workflow-kit blob: ${path}`, EXIT.unavailable);
      return { path, bytes: result.stdout, mode: fileMode };
    });
    requireThat(['cli.mjs', 'bin/pi'].every(path => expected.has(path)) && expected.get('bin/pi')?.mode === '100755',
      'Lane patches must retain cli.mjs and executable bin/pi', EXIT.reject);
    return distribution(repo, sha, patched);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

function lanePin(env, version) {
  const raw = /^KIT_VERSION=([^\n]*)$/gm;
  const pins = [...env.matchAll(raw)];
  requireThat(pins.length <= 1 && (pins.length ? pin.test(pins[0][1]) || pins[0][1] === '' : parseEnv(env).KIT_VERSION === undefined),
    'Expected at most one literal KIT_VERSION assignment', EXIT.reject);
  const assignment = `KIT_VERSION=${version}`;
  const next = pins.length ? env.replace(raw, assignment) : `${env}${env && !env.endsWith('\n') ? '\n' : ''}${assignment}\n`;
  requireThat(parseEnv(next).KIT_VERSION === version, 'Conflicting KIT_VERSION assignment', EXIT.reject);
  return next;
}

function matches(dir, files) {
  const expected = new Map(files.map(file => [file.path, file]));
  function walk(parent, prefix = '') {
    return readdirSync(parent).every(name => {
      const path = join(parent, name);
      const stat = lstat(path);
      const rel = `${prefix}${name}`;
      if (stat.isDirectory()) return walk(path, `${rel}/`);
      const file = expected.get(rel);
      return file && stat.isFile() && (stat.mode & 0o777) === file.mode &&
        readFileSync(path).equals(file.bytes) && expected.delete(rel);
    });
  }
  return walk(dir) && expected.size === 0;
}

// Both live paths and the staging area are in the isolated candidate. The
// staged pin's final rename is the commit point; before it, recover the old
// tree on error or on the next mutating invocation after an interruption.
function recover(stage, dest) {
  const next = join(stage, 'next');
  const previous = join(stage, 'previous');
  const readyUpdate = join(stage, 'ready-update');
  const readyInstall = join(stage, 'ready-install');
  if (lstat(join(stage, 'lane.env'))) {
    if (lstat(readyUpdate) && lstat(previous)) {
      rmSync(dest, { recursive: true, force: true });
      renameSync(previous, dest);
    } else if (lstat(readyInstall) && !lstat(next)) {
      rmSync(dest, { recursive: true, force: true });
    }
  }
  // Clear the markers before deleting staging files so cleanup is repeatable.
  rmSync(readyUpdate, { recursive: true, force: true });
  rmSync(readyInstall, { recursive: true, force: true });
  rmSync(stage, { recursive: true, force: true });
}

function promote(stage, dest, existing, files, lane, nextEnv, laneMode) {
  const next = join(stage, 'next');
  const stagedLane = join(stage, 'lane.env');
  mkdirSync(stage);
  try {
    mkdirSync(next);
    for (const { path, mode, bytes } of files) {
      const output = join(next, path);
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, bytes, { mode });
      chmodSync(output, mode);
    }
    writeFileSync(stagedLane, nextEnv, { mode: laneMode });
    chmodSync(stagedLane, laneMode);
    mkdirSync(join(stage, existing ? 'ready-update' : 'ready-install'));
    mkdirSync(dirname(dest), { recursive: true });
    if (existing) renameSync(dest, join(stage, 'previous'));
    renameSync(next, dest);
    renameSync(stagedLane, lane);
  } catch (error) {
    recover(stage, dest);
    throw error;
  }
  try { recover(stage, dest); }
  catch (error) { console.warn(`workflow-kit: installed successfully; staging cleanup pending: ${error.message}`); }
}

export function vendor(args) {
  const { values, positionals } = options(args, { target: { type: 'string' }, state: { type: 'string' },
    source: { type: 'string' }, publication: { type: 'string' }, 'lane-repo': { type: 'string' } }, true);
  const [command] = positionals;
  requireThat(positionals.length === 1 && ['check', 'install', 'update'].includes(command) && text(values.target) && text(values.state),
    'vendor (check|install|update) --target REPO_DIR --state RUN_DIR [--source A4S_URL_OR_DIR] [--publication SHA] [--lane-repo OWNER/REPO]');
  requireThat(!values.publication || (oid.test(values.publication) && values.source && isAbsolute(values.source)),
    '--publication requires a full commit and an absolute local --source');
  const target = resolve(values.target);
  const state = resolve(values.state);
  const fromTarget = relative(target, state);
  requireThat(fromTarget === '..' || fromTarget.startsWith(`..${sep}`) || isAbsolute(fromTarget),
    'Release state must be outside the candidate');
  directory(target);
  requireThat(git(target, ['rev-parse', '--show-toplevel']).trim() === target, 'Target must be the repository root');
  const dagu = join(target, '.dagu');
  directory(dagu);
  const dest = join(target, vendorPath);
  const stage = join(dagu, '.workflow-kit-transaction');
  const lane = join(dagu, 'lane.env');
  const source = values.source ?? upstream;
  const sourceRepo = /^[a-z][a-z\d+.-]*:\/\//i.test(source) || /^[^/]+@[^/]+:/.test(source) ? source : resolve(source);
  const result = locked(dagu, () => {
    directory(dirname(dest), { missing: true });
    if (lstat(stage)) {
      requireThat(command !== 'check', 'Interrupted vendor operation; resume install or update', EXIT.unavailable);
      recover(stage, dest);
    }
    const existing = lstat(dest);
    requireThat(!existing || existing.isDirectory(), 'Expected a regular vendor directory', EXIT.reject);
    const laneStat = lstat(lane);
    requireThat(laneStat?.isFile(), 'Expected a regular .dagu/lane.env', EXIT.reject);
    const env = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(lane));
    directory(state, { create: true });
    const release = locked(state, () => selectRelease(state, sourceRepo, values.publication), true);
    const version = `a4s@${release.sha}`;
    const nextEnv = lanePin(env, version);
    const files = laneDistribution(target, release, values['lane-repo']);
    const current = Boolean(existing && nextEnv === env && matches(dest, files));
    if (command === 'check' || current) return { status: current ? 'current' : existing ? 'outdated' : 'missing', version };
    requireThat(Boolean(existing) === (command === 'update'), existing ? 'Kit already installed; use update' : 'No kit installed; use install');
    promote(stage, dest, existing, files, lane, nextEnv, laneStat.mode & 0o777);
    return { status: existing ? 'updated' : 'installed', version };
  }, true);
  console.log(JSON.stringify(result));
}
