import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { atomicWrite, locked, text } from './runtime.mjs';

export const LIMIT = 3;
export const OPERATOR_REASONS = Object.freeze(['new-permission', 'spending', 'physical-action', 'unconfirmed-live-cleanup']);

const aliases = new Map([
  ['permission', 'new-permission'],
  ['unconfirmed-hardware-cleanup', 'unconfirmed-live-cleanup'],
]);
const evidencePatterns = new Map([
  ['new-permission', /\b(?:(?:HTTP(?:\/\d+(?:\.\d+)?|\s+Error)?|status(?:\s+code)?)\s*403|requested\s+URL\s+returned\s+error:\s*403|403\s+Forbidden|INSUFFICIENT_SCOPES|permission\s+denied|access\s+denied|not\s+authorized|missing\s+(?:required\s+)?(?:[\w-]+\s+)?scopes?|scopes?\s+(?:required|missing|denied)|insufficient\s+permissions?|new\s+permission|permissions?\s+(?:required|missing|denied))\b/i],
  ['spending', /\b(?:billing\s+limit\s+exceeded|invoice\s+(?:is\s+)?(?:due|overdue|unpaid)|paid\s+plan|credit\s+card|payment\s+required|HTTP(?:\/\d+(?:\.\d+)?|\s+Error)?\s*402)\b|\b(?:charges?|costs?|spend(?:ing)?)\s+\$\s*\d+\b|\b\d+(?:\.\d{2})?\s+(?:USD|EUR|MXN)\b|\$\s*\d+(?:\.\d{2})?\s*(?:\/\s*(?:mo|month|hr|hour|day)|per\s+(?:month|hour|day|request))\b/i],
  ['physical-action', /\b(?:(?:connect|reconnect|unplug|replace|reseat) (?:the )?(?:\w+ ){0,2}cable|(?:requires?|needs?) (?:onsite |on-site )?(?:hardware|physical) access|(?:press|hold) (?:the )?(?:power |reset )?button|(?:manual|onsite|on-site) reboot|power[- ]cycl(?:e|ing))\b/i],
  ['unconfirmed-live-cleanup', /\b(?:(?:PVE|Proxmox|host) still (?:lists|shows|reports) .+|VMID\s*[:#=]?\s*\d+ (?:is |still )?(?:visible|present|listed) after (?:cleanup|removal)|(?:live|hardware) (?:cleanup|removal) (?:could not|cannot) be confirmed)\b/i],
]);

export const operatorReason = reason => aliases.get(reason) ?? reason;

// Match missing or invalid inputs, not a passing log that merely names them.
// Include the action messages emitted by upgradeAdmission.
const kitPrerequisitePatterns = [
  /\b(?:configure an absolute KIT_UPGRADE_DIR|KIT_UPGRADE_DIR\s+(?:is\s+)?(?:missing|unset|not\s+(?:set|configured))|(?:missing|unset)\s+KIT_UPGRADE_DIR)\b/i,
  /\b(?:(?:specify one|add the) full Workflow-kit publication commit|(?:missing|no)\s+(?:full\s+|immutable\s+)?(?:Workflow-kit\s+)?publication (?:commit|reference)|publication (?:commit|reference)\s+(?:is\s+)?missing)\b/i,
  /\b(?:stage a readable worker authorization|correct the worker authorization|(?:missing|no)\s+worker (?:grant|authorization)|worker (?:grant|authorization)\s+(?:is\s+)?missing)\b/i,
  /\b(?:restore worker access to the staged a4s\.git|re-stage the authorized publication)\b/i,
];
export function hasKitPrerequisiteEvidence(evidence) {
  return text(evidence) && kitPrerequisitePatterns.some(pattern => pattern.test(evidence));
}

export function hasVerifiedOperatorEvidence(reason, evidence) {
  return hasKitPrerequisiteEvidence(evidence) ||
    (text(evidence) && (evidencePatterns.get(operatorReason(reason))?.test(evidence) ?? false));
}

export function validateAttemptRecord(record) {
  const errors = [];
  if (!text(record?.cause?.evidence)) errors.push('Cause evidence is required');
  if (!text(record?.change)) errors.push('A description of the change or action is required');
  if (!text(record?.replay)) errors.push('A replay or verification result is required');
  return { valid: errors.length === 0, errors };
}

function withCounters(dir, action) {
  mkdirSync(dir, { recursive: true });
  return locked(dir, () => action(join(dir, 'counters.json')), true);
}

function readCounters(path) {
  let source;
  try {
    source = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('unreadable counter', { cause: error });
  }
  let counters;
  try {
    counters = JSON.parse(source);
  } catch (error) {
    throw new Error('unreadable counter', { cause: error });
  }
  const runList = runs => Array.isArray(runs) && runs.every(text) && new Set(runs).size === runs.length;
  if (!counters || typeof counters !== 'object' || Array.isArray(counters)) throw new Error('invalid counter');
  for (const counter of Object.values(counters)) {
    if (!counter || !runList(counter.allRuns ?? counter.runs) ||
        !runList(counter.cycleRuns ?? counter.runs) || typeof counter.notified !== 'boolean') {
      throw new Error('invalid counter');
    }
    counter.allRuns ??= counter.runs;
    counter.cycleRuns ??= [...counter.runs];
    delete counter.runs;
    delete counter.reopened;
  }
  return counters;
}

const causeKey = (repo, cause) => `cause:${repo}:${cause}`;
const issueKey = (repo, issue) => `issue:${repo}#${issue}`;

function suppress(dir, event, decision) {
  appendFileSync(join(dir, 'suppressed.jsonl'), JSON.stringify({ at: new Date().toISOString(), event: event ?? null, ...decision }) + '\n');
  return decision;
}

export function recordDeferredIncident(dir, event, reason) {
  const deferred = join(dir, 'deferred');
  mkdirSync(deferred, { recursive: true });
  const identity = event?.retry && [event.dag, event.runId, event.retry.kind].join(':');
  const key = identity ? createHash('sha256').update(identity).digest('hex') : randomUUID();
  atomicWrite(join(deferred, `${key}.json`), JSON.stringify({ at: new Date().toISOString(), event: event ?? null, reason }));
  console.error(`workflow-kit RCA gate: deferred incident (${reason})`);
  return suppress(dir, event, { action: 'queue', reason });
}

export function gateDir(dags = process.env.DAGU_DAGS_DIR ||
    join(process.env.DAGU_HOME || join(process.env.HOME ?? '', '.dagu'), 'dags')) {
  return join(dags, '.dag-rca', 'gate');
}

function eventKeys({ repo, causeRepo = repo, cause, issue }) {
  return [text(cause) && causeKey(causeRepo, cause), Number.isSafeInteger(issue) && issue > 0 && issueKey(repo, issue)].filter(Boolean);
}

function assess(counters, keys, event) {
  const current = keys.map(key => counters[key] ??= { allRuns: [], cycleRuns: [], notified: false });
  const active = current.filter(counter => !counter.allRuns.includes(event.runId) || counter.cycleRuns.includes(event.runId));
  for (const counter of active) {
    if (counter.cycleRuns.includes(event.runId)) continue;
    counter.cycleRuns.push(event.runId);
    counter.allRuns.push(event.runId);
  }
  const runs = active.reduce((most, counter) => counter.cycleRuns.length > most.length ? counter.cycleRuns : most, []);
  const notice = active.find(counter => counter.notified);
  const pending = active.find(counter => counter.pendingRun);
  const reason = operatorReason(event.operatorReason);
  const verified = hasVerifiedOperatorEvidence(reason, event.operatorEvidence);
  const base = { failures: runs.length, runs };
  const decision = !active.length ? { action: 'queue', reason: 'previous cycle', ...base } :
    notice ? { action: 'already-notified', reason: 'previously notified', ...base } :
      pending && pending.pendingRun !== event.runId ? { action: 'queue', reason: 'notice delivery pending', ...base } :
      pending || runs.length >= LIMIT || verified ? { action: 'notify', ...base } :
        { action: 'queue', reason: OPERATOR_REASONS.includes(reason) ? 'unverified operator reason' : 'below limit', ...base };
  return { active, notice, decision };
}

export function previewNotice(dir, event) {
  try {
    return assess(readCounters(join(dir, 'counters.json')), eventKeys(event), event).decision;
  } catch {
    return { action: 'queue' };
  }
}

/**
 * Record distinct failures in both dimensions. The notification callback runs
 * under the same lock so concurrent incidents cannot both start a thread.
 * An internal record-only call saves the failure without claiming a notice.
 */
export function admit(dir, event, { recordOnly = false, deliver = undefined } = {}) {
  const keys = eventKeys(event ?? {});
  if (!text(event?.repo) || !text(event?.runId) || !keys.length) {
    return recordDeferredIncident(dir, event, 'incomplete event');
  }
  return withCounters(dir, path => {
    let counters;
    try {
      counters = readCounters(path);
    } catch (error) {
      return recordDeferredIncident(dir, event, error.message);
    }
    const { active, notice, decision } = assess(counters, keys, event);
    atomicWrite(path, JSON.stringify(counters));
    if (recordOnly || decision.action === 'queue') {
      return decision.action === 'queue' ? suppress(dir, event, decision) : decision;
    }
    if (decision.action === 'notify') {
      // Reserve the notification for this run before invoking the adapter. A
      // later run must not start a new thread while this delivery is uncertain.
      for (const counter of active) counter.pendingRun = event.runId;
      atomicWrite(path, JSON.stringify(counters));
      const state = deliver?.(decision.action);
      const includedRuns = [...new Set(active.flatMap(counter => counter.cycleRuns))];
      for (const counter of active) {
        delete counter.pendingRun;
        Object.assign(counter, { notified: true, noticeState: state, updates: includedRuns });
      }
    } else if (!notice.updates?.includes(event.runId)) {
      deliver?.(decision.action, notice.noticeState);
      // Any dimension that led to this thread must deduplicate the update.
      for (const counter of Object.values(counters)) {
        if (counter === notice || (notice.noticeState && counter.noticeState === notice.noticeState)) {
          (counter.updates ??= []).push(event.runId);
        }
      }
      for (const counter of active.filter(counter => !counter.notified)) {
        Object.assign(counter, { notified: true, noticeState: notice.noticeState, updates: [...notice.updates] });
      }
    }
    atomicWrite(path, JSON.stringify(counters));
    return decision.action === 'notify' ? decision : suppress(dir, event, decision);
  });
}

export function markFixed(dir, event) {
  return withCounters(dir, path => {
    const counters = readCounters(path);
    const fixed = new Set(eventKeys(event).map(key => counters[key] ??= { allRuns: [], cycleRuns: [], notified: false }));
    const notices = new Set([...fixed].filter(counter => counter.lastFix !== event.runId && counter.noticeState)
      .map(counter => counter.noticeState));
    for (const counter of Object.values(counters)) {
      if (notices.has(counter.noticeState)) fixed.add(counter);
    }
    for (const counter of fixed) {
      if (counter.lastFix === event.runId) continue;
      if (!counter.allRuns.includes(event.runId)) counter.allRuns.push(event.runId);
      Object.assign(counter, { cycleRuns: [], notified: false, lastFix: event.runId });
      delete counter.pendingRun;
      delete counter.noticeState;
      delete counter.updates;
    }
    atomicWrite(path, JSON.stringify(counters));
  });
}
