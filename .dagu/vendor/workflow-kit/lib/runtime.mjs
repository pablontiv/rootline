import { spawnSync } from 'node:child_process';
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

export const EXIT = Object.freeze({ pass: 0, reject: 10, baseMoved: 11, usage: 64, malformed: 65, unavailable: 69, transient: 75, deadline: 124 });

export class KitError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
/** @param {number} [status] */
export function requireThat(condition, message, status = EXIT.usage) {
  if (!condition) throw new KitError(status, message);
}
/**
 * @template {Record<string, {type: 'string' | 'boolean'}>} T
 * @param {string[]} args
 * @param {T} definitions
 * @returns {{values: {[K in keyof T]?: T[K]['type'] extends 'string' ? string : boolean}, positionals: string[]}}
 */
export function options(args, definitions, allowPositionals = false) {
  try { return /** @type {any} */ (parseArgs({ args, options: definitions, allowPositionals })); }
  catch (error) { throw new KitError(EXIT.usage, error.message); }
}
export function main(action) {
  try { process.exitCode = action() ?? EXIT.pass; }
  catch (error) {
    console.error(`workflow-kit: ${error.message}`);
    process.exitCode = error instanceof KitError ? error.status : EXIT.unavailable;
  }
}

/** @param {Omit<import('node:child_process').SpawnSyncOptions, 'encoding'>} overrides */
export function run(program, args, overrides = {}) {
  const result = spawnSync(program, args, { stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 64 * 1024 * 1024, ...overrides });
  if (result.error || result.signal) throw new KitError(EXIT.unavailable, `Could not run ${program} (${result.error?.message ?? result.signal})`);
  return result;
}
/** @param {number} [failure] */
export function checked(program, args, failure = EXIT.unavailable, overrides = undefined) {
  return checkedBytes(program, args, failure, overrides)?.toString('utf8');
}
/** @param {number} failure */
export function checkedBytes(program, args, failure, overrides = undefined) {
  const result = run(program, args, overrides);
  if (result.status !== 0) throw new KitError(failure, `${program} failed (${result.status})`);
  return result.stdout;
}

export function lstat(path) {
  return lstatSync(path, { throwIfNoEntry: false });
}
// Check every existing component, not just the final path. The caller must
// own the state area and serialize changes to it; this is not an OS sandbox.
export function directory(path, { create = false, missing = false } = {}) {
  const full = resolve(path);
  if (dirname(full) === full) return true;
  if (!directory(dirname(full), { create, missing })) return false;
  if (create) mkdirSync(full, { recursive: true, mode: 0o700 });
  const stat = lstat(full);
  if (!stat && missing) return false;
  requireThat(stat?.isDirectory(), 'Expected a real directory (no symlinks)');
  return true;
}

// flock locks the open file description shared with its parent via fd 3.
// Keep the parent descriptor open until the entire critical section is done.
export function locked(path, action, onDirectory = false) {
  const flags = onDirectory ? constants.O_RDONLY | constants.O_DIRECTORY : constants.O_RDWR | constants.O_CREAT;
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    if (!onDirectory) {
      const stat = fstatSync(fd);
      requireThat(stat.isFile() && stat.nlink === 1, 'Expected a single-link regular lock file');
    }
    checked('flock', ['-x', '3'], EXIT.unavailable, { stdio: ['ignore', 'ignore', 'inherit', fd] });
    return action();
  } finally { closeSync(fd); }
}

export function atomicWrite(path, data) {
  const staging = mkdtempSync(join(dirname(path), '.workflow-kit-'));
  try {
    const temp = join(staging, 'content');
    writeFileSync(temp, data, { mode: 0o600 });
    renameSync(temp, path);
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

export function withTemporaryDaguHome(action, env = process.env) {
  const home = mkdtempSync(join(tmpdir(), 'workflow-kit-dagu-'));
  try {
    // Inherited Dagu path settings can override DAGU_HOME.
    const checkEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(DAGU_|DAG_RUN_)/.test(key)));
    return action({ ...checkEnv, DAGU_HOME: home });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

export const positive = /^[1-9][0-9]*$/;
export const identifier = /^[A-Za-z0-9_-]+$/;
export const pin = /^a4s@[0-9a-f]{40}$/;
export const repoSlug = /^[\w.-]+\/[\w.-]+$/;
export const text = value => typeof value === 'string' && value.trim().length > 0;
export const finalLine = value => value.split(/\r?\n/).findLast(line => line.trim()) ?? '';
