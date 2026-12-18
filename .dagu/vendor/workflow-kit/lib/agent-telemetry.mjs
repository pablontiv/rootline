import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { directory, EXIT, options, requireThat, text } from './runtime.mjs';

export const SCHEMA = 'a4s.agent-run';
export const VERSION = 1;

const oneOf = (...values) => value => values.includes(value);
const nullable = check => value => value === null || check(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const name = value => text(value) && value.length <= 200 && !/\p{Cc}/u.test(value);
const names = value => Array.isArray(value) && value.length <= 16 && value.every(name);
const sha256 = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const instant = value => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;

// Exact keys keep prompts, tool content and unbounded metadata out of records.
// A null measurement is unknown; zero is an observed zero.
const shape = {
  schema: oneOf(SCHEMA),
  version: oneOf(VERSION),
  run_id: name,
  attempt_id: name,
  step: name,
  invocation: value => count(value) && value > 0,
  role: oneOf('implementation', 'qa', 'experiment', 'other'),
  engine: name,
  model: { requested: nullable(name), observed: names },
  thinking: nullable(name),
  instructions_sha256: nullable(sha256),
  started_at: instant,
  duration_ms: nullable(count),
  outcome: oneOf('unfinished', 'completed', 'failed', 'unavailable', 'interrupted'),
  exit_code: nullable(value => count(value) && value <= 255),
  stop_reason: nullable(name),
  sessions: names,
  trace: nullable(value => /^[0-9a-f]{32}$/.test(value?.trace_id) && /^[0-9a-f]{16}$/.test(value.parent_span_id) &&
    Object.keys(value).length === 2),
  calls: { agent: nullable(count), auxiliary: nullable(count), without_usage: nullable(count) },
  usage: { input_tokens: nullable(count), cache_read_tokens: nullable(count), cache_write_tokens: nullable(count), output_tokens: nullable(count) },
  retries: { step: count, agent: nullable(count), provider: nullable(count) },
  coverage: {
    session: oneOf('complete', 'partial', 'missing'),
    usage: oneOf('complete', 'partial', 'missing'),
    cache: oneOf('reported', 'ambiguous_zero', 'missing'),
    provider_retries: oneOf('reported', 'unavailable'),
  },
};

function problems(value, expected, path) {
  if (typeof expected === 'function') return expected(value) ? [] : [`${path}: invalid value`];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [`${path}: expected an object`];
  return [
    ...Object.keys(value).filter(key => !Object.hasOwn(expected, key)).map(key => `${path}.${key}: unknown field`),
    ...Object.entries(expected).flatMap(([key, check]) => problems(value[key], check, `${path}.${key}`)),
  ];
}

/** Return every reason a record does not follow the v1 format. */
export function agentRunProblems(record) {
  const found = problems(record, shape, 'record');
  if (found.length) return found;
  const { calls, coverage, retries, usage } = record;
  const rule = (ok, message) => { if (!ok) found.push(`record: ${message}`); };
  rule((record.outcome === 'unfinished') === (record.duration_ms === null), 'only an unfinished invocation lacks a duration');
  const code = record.exit_code;
  rule({ unfinished: code === null, completed: code === 0, unavailable: code === 69, interrupted: code === null || code > 128,
    failed: code > 0 && code <= 128 && code !== 69 }[record.outcome], 'the outcome must match the exit code');
  rule(Object.values(calls).every(value => (value === null) === (coverage.session === 'missing')), 'calls are known only from a session');
  rule(calls.without_usage === null || calls.without_usage <= calls.agent + calls.auxiliary, 'more calls lack usage than were observed');
  rule(Object.values(usage).every(value => (value === null) === (coverage.usage === 'missing')), 'token counts must be null exactly when usage is missing');
  rule(coverage.usage !== 'complete' || (coverage.session === 'complete' && calls.without_usage === 0), 'complete usage needs a complete session');
  rule((coverage.cache === 'missing') === (coverage.usage === 'missing'), 'cache coverage must follow usage coverage');
  rule((retries.provider === null) === (coverage.provider_retries === 'unavailable'), 'an unavailable provider retry count must be null');
  rule(usage.input_tokens === null || usage.input_tokens >= usage.cache_read_tokens + usage.cache_write_tokens, 'input tokens include cache tokens');
  rule(retries.step === record.invocation - 1, 'step retries must match the invocation');
  return found;
}

/** Print a run's records as JSON Lines, rejecting any that break the format. */
export function agentTelemetry(args) {
  const { values } = options(args, { 'run-state': { type: 'string' } });
  requireThat(text(values['run-state']), 'agent-telemetry --run-state DIR');
  const attempts = join(values['run-state'], 'attempts');
  directory(attempts);
  const records = [];
  let failed = false;
  for (const attempt of readdirSync(attempts).sort()) {
    const dir = join(attempts, attempt, 'agent-telemetry');
    if (!directory(dir, { missing: true })) continue;
    for (const file of readdirSync(dir).filter(entry => entry.endsWith('.json')).sort()) {
      let record;
      let found;
      try {
        record = JSON.parse(readFileSync(join(dir, file), 'utf8'));
        found = agentRunProblems(record);
      } catch (error) { found = [error.message]; }
      if (!found.length) records.push(record);
      else {
        console.error(`${join(dir, file)}: ${found.join('; ')}`);
        failed = true;
      }
    }
  }
  records.sort((a, b) => a.started_at < b.started_at ? -1 : a.started_at > b.started_at ? 1 : 0);
  for (const record of records) console.log(JSON.stringify(record));
  return failed ? EXIT.reject : EXIT.pass;
}
