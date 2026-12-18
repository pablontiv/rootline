import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, writeJson } from './lane.mjs';
import { directory, EXIT, locked, requireThat } from './runtime.mjs';

const maxStreak = 5;
const minute = 60_000;
const root = state => join(state, 'infra-cooldown');
const file = (state, issue) => join(root(state), `${issue}.json`);

function read(state, issue) {
  if (!directory(root(state), { missing: true })) return;
  const record = readJson(file(state, issue));
  if (record === undefined) return;
  requireThat(Number.isInteger(record?.count) && record.count >= 1 && record.count <= maxStreak &&
    Number.isSafeInteger(record.until) && record.until >= 0 && record.until <= 8.64e15 && typeof record.runId === 'string',
  `Invalid infrastructure cooldown state for #${issue}`, EXIT.unavailable);
  return record;
}

export function coolingDown(state, issue, now = Date.now()) {
  let record;
  try { record = read(state, issue); }
  catch (error) {
    // State failure must not hold an issue indefinitely.
    console.error(`workflow-kit: cannot read infrastructure cooldown for #${issue}: ${error.message}`);
    return false;
  }
  if (!record || record.until <= now) return false;
  console.error(`workflow-kit: #${issue} on infrastructure cooldown until ${new Date(record.until).toISOString()}`);
  return true;
}

// One failure per root run, even if the notification step retries. Once the
// cooldown expires, admit a probe; keep the streak until a non-69 outcome.
export function recordInfrastructure(c, unavailable, now = Date.now()) {
  if (!c.config.infraCooldown || c.experiment || !c.issue) return;
  if (!directory(c.state, { create: unavailable, missing: !unavailable })) return;
  return locked(c.state, () => {
    const prior = read(c.state, c.issue);
    if (!unavailable) {
      if (prior) rmSync(file(c.state, c.issue));
      return;
    }
    if (prior?.runId === c.runId) return prior;
    const count = Math.min(maxStreak, (prior?.count ?? 0) + 1);
    const until = count === 1 ? 0 : now + (30 * 2 ** (count - 2)) * minute;
    const record = { count, until, runId: c.runId };
    directory(root(c.state), { create: true });
    writeJson(file(c.state, c.issue), record);
    return record;
  }, true);
}
