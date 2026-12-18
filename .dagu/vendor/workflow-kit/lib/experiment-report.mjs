import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isIPv6 } from 'node:net';
import { EXIT, KitError, options, positive, requireThat } from './runtime.mjs';

export const REPORT_LIMIT = 12 * 1024;
const reject = rule => { throw new KitError(EXIT.reject, `Report rejected: ${rule}`); };
const controls = /[\p{Cc}\p{Cf}]/u;
// A conservative backstop; the exact bytes still require independent review.
const credential = /-----BEGIN [A-Z ]*PRIVATE KEY-----|gh[pousr]_[a-z0-9]+|github_pat_[a-z0-9_]+|(?:sk-|xox[baprs]-)[a-z0-9_-]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}|\bBearer\s+\S+|(?:password|secret|token|api[_ -]?key)\s*[:=]\s*\S+|https?:\/\/[^\s/]+@/i;
// Exempt only complete, case-sensitive system device tokens.
const privatePath = /(?:^|[\s"'`(=:])(?:~[\\/]|\/(?!\/|dev\/(?:null|stdin|stdout|stderr)(?:$|[\s"'`)]))[\w.-]+(?:\/|\b)|[a-zA-Z]:[\\/]|\\\\)/m;
const privateHost = /\b(?:localhost|\d{1,3}(?:\.\d{1,3}){3})\b|\.(?:local|lan)(?![a-z0-9-])/i;
const pii = /[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b\d{3}-\d{2}-\d{4}\b|(?:\+\d{1,3}[ .-]?)?(?:\(\d{3}\)|\b\d{3})[ .-]\d{3}[ .-]\d{4}\b/i;

export function unsafeText(value) {
  if (controls.test(value.replaceAll('\n', ''))) return 'control characters or non-LF line breaks';
  if (/```|<!--/.test(value)) return 'code fence or HTML comment';
  if (credential.test(value) || privatePath.test(value)) return 'possible credential or private path';
  if (pii.test(value)) return 'possible personal information';
  if (privateHost.test(value)) return 'possible private hostname or IP address';
  for (const [token] of value.matchAll(/[0-9a-f:.]+/gi)) {
    if (!token.includes(':')) continue;
    const address = token.replace(/^\.+|\.+$/g, '');
    if (isIPv6(address) || (address.startsWith(':') && isIPv6(address.slice(1)))) return 'possible IP address';
  }
}

export function reportLimit(value) {
  if (value === undefined) return REPORT_LIMIT;
  requireThat(positive.test(value) && Number(value) <= REPORT_LIMIT, `Report byte limit must be between 1 and ${REPORT_LIMIT}`);
  return Number(value);
}

export function readReport(path, limit = REPORT_LIMIT) {
  // The host owns the staging parent; do not follow or block on runner files.
  let report;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) reject('expected a single-link regular file');
      if (stat.size > limit) reject(`report exceeds ${limit} bytes`);
      const bytes = Buffer.alloc(limit + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = readSync(fd, bytes, length, bytes.length - length, null);
        if (!count) break;
        length += count;
      }
      if (length > limit) reject(`report exceeds ${limit} bytes`);
      report = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
    } finally { closeSync(fd); }
  } catch (error) {
    if (error.code === 'ENOENT') reject('report is missing');
    if (error.code === 'ELOOP') reject('report must not be a symlink');
    if (error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') reject('report is not valid UTF-8');
    throw error;
  }
  if (!/^VERDICT: (PASS|FAIL|INCONCLUSIVE)\nSummary: \S[^\n]{0,239}\n\n\S/u.test(report)) {
    reject('expected a verdict, one-line summary, blank line, and evidence');
  }
  return report.replace(/\n*$/, '\n');
}

export function validateReport(path, limit = REPORT_LIMIT) {
  const report = readReport(path, limit);
  const unsafe = unsafeText(report);
  if (unsafe) reject(unsafe);
  return report;
}

export function experimentReport(args) {
  const { values, positionals: [path, ...extra] } = options(args, { 'max-bytes': { type: 'string' } }, true);
  requireThat(path && !extra.length, 'experiment-report [--max-bytes N] FILE');
  process.stdout.write(validateReport(path, reportLimit(values['max-bytes'])));
}
