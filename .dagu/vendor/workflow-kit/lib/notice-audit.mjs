import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const direct = /\bt3-notify\.sh\b|\bdelivery\.sh['"]?[\s,]+['"]?notify\b|(?:\bt3\b|\$(?:\{(?:DAGU_)?T3_BIN[^}]*\}|(?:DAGU_)?T3_BIN\b))['"]?[\s,\[]+['"]?thread['"]?[\s,]+['"]?(?:start|send)\b/i;
const genericNotify = /(?:\bworkflow-kit|\bcli\.mjs)['"]?[\s,]+['"]?notify\b/i;
const experimentPass = /\bexperiment(?:[\s_-]+verdict)?[\s:_-]+\**PASS\b/i;
const rcaLabel = /\[dag-rca(?:-agent)?\]/i;
const failure = /\b(?:fail(?:ure|ed)?|escalat\w*|infrastructure|incident|rejected|inconclusive|non[-_ ]PASS|not[-_ ]PASS)\b/i;
const code = /\.(?:sh|bash|zsh|ya?ml|[cm]?js|ts|py)$/i;
const ignoredDirectories = new Set(['.git', 'state', 'worktrees', 'node_modules']);

export function auditLaneNotices(repoRoot) {
  const violations = [];
  const lane = join(repoRoot, '.dagu');
  function inspect(path, contents) {
    const file = relative(repoRoot, path);
    const lines = contents.split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      const start = index;
      let command = lines[index];
      if (/^\s*(?:#|\/\/)/.test(command)) continue;
      while (/\\\s*$|\|\s*$/.test(command) && index + 1 < lines.length) {
        command = command.trimEnd().replace(/\\$/, '') + ' ' + lines[++index].trimStart();
      }
      const incident = failure.test(command) || rcaLabel.test(command);
      const uncheckedKitNotice = genericNotify.test(command) && incident && !rcaLabel.test(command);
      if (!(direct.test(command) || uncheckedKitNotice) || (experimentPass.test(command) && !incident)) continue;
      violations.push({
        file,
        line: start + 1,
        text: command.trim(),
        reason: 'Direct T3 notice may bypass the workflow-kit RCA gate',
      });
    }
  }
  // Check the adapter's known dispatch shape. The two entry points into the
  // shared sender are the non-RCA guard and the admit callback.
  function inspectKitNotifier(path) {
    let contents;
    try {
      contents = readFileSync(path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    const source = contents.replace(/^\s*\/\/.*$/gm, '');
    const label = /const \[noticeLabel\] = message\.trimStart\(\)\.split\(\/\\s\/, 1\);/;
    const bothLabels = /const rcaNotice = noticeLabel === '\[dag-rca\]' \|\| noticeLabel === '\[dag-rca-agent\]';/;
    const nonRca = /if \(!rcaNotice\) return deliverLocked\(\);/;
    const admitted = /\badmit\(dir, event, \{ deliver\(action, existingState\) \{\s*if \(action === 'notify'\) \{\s*deliverLocked\(\);/;
    const starts = [...source.matchAll(/\[\s*['"]thread['"]\s*,\s*['"]start['"]|\bt3\s+thread\s+start\b/g)];
    const sender = source.indexOf('function deliver() {');
    const wrapper = source.indexOf('function deliverLocked() {');
    const singleStartInSender = starts.length === 1 && sender >= 0 && starts[0].index > sender && starts[0].index < wrapper;
    if (label.test(source) && bothLabels.test(source) && nonRca.test(source) && admitted.test(source) &&
        [...source.matchAll(/\bdeliverLocked\b/g)].length === 3 &&
        [...source.matchAll(/\bdeliver\b/g)].length === 4 && singleStartInSender) return;
    violations.push({ file: relative(repoRoot, path), line: 1, text: 'notify.mjs',
      reason: '[dag-rca] and [dag-rca-agent] must reach T3 only through admit()' });
  }
  function walk(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (dir === lane && error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!ignoredDirectories.has(entry.name) && path !== join(lane, 'vendor', 'workflow-kit')) walk(path);
      } else if ((entry.isFile() || entry.isSymbolicLink()) && !/\.test\.ya?ml$/i.test(entry.name)) {
        const contents = readFileSync(path, 'utf8');
        if (code.test(entry.name) || /^#![^\n]*\b(?:bash|sh|zsh|node|python[23]?)\b/.test(contents)) inspect(path, contents);
      }
    }
  }
  walk(lane);
  inspectKitNotifier(join(repoRoot, 'packages', 'workflow-kit', 'lib', 'notify.mjs'));
  inspectKitNotifier(join(lane, 'vendor', 'workflow-kit', 'lib', 'notify.mjs'));
  return { ok: violations.length === 0, violations };
}
