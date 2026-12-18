export const issueBodyLimit = 2500;

export const postLandHostSetupHeading = 'Post-land host setup';
const postLandHostSetupKey = postLandHostSetupHeading.toLowerCase();
// Keep this list aligned with the section labels in .github/ISSUE_TEMPLATE/factory.yml.
const allowed = new Set(['goal', 'acceptance criteria', 'edge cases', 'out of scope', postLandHostSetupKey, 'blocked by']);
const checklist = /^ {0,3}[-*+][ \t]+\[[ xX]\](?:[ \t]+|$)/;

function parseSections(body) {
  const sections = new Map();
  const unknown = new Set();
  const duplicates = new Set();
  let section;
  let fence;
  for (const line of body.split(/\r\n?|\n/)) {
    if (fence) {
      section?.push({ line, fenced: true });
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (close?.[0] === fence[0] && close.length >= fence.length) fence = undefined;
      continue;
    }
    const open = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(line);
    if (open) {
      fence = open[1] ?? open[2];
      section?.push({ line, fenced: true });
      continue;
    }
    const heading = /^ {0,3}#{1,6}(?:[ \t]+|$)(.*)$/.exec(line);
    if (heading) {
      const name = heading[1].replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim();
      const key = name.toLowerCase();
      if (!allowed.has(key)) unknown.add(name || '(empty heading)');
      section = sections.get(key);
      if (section) duplicates.add(name);
      else sections.set(key, section = []);
      continue;
    }
    // Standalone comments (such as the RCA marker) are not visible content.
    if (!/^\s*<!--(?:(?!-->).)*-->\s*$/.test(line)) section?.push({ line, fenced: false });
  }
  return { sections, unknown, duplicates };
}

export function postLandHostSetup(body) {
  const { sections } = parseSections(body);
  const content = (sections.get(postLandHostSetupKey) ?? []).map(({ line }) => line).join('\n').trim();
  return /^(?:none|_no response_)$/i.test(content) ? '' : content;
}

export function issueShapeErrors(body) {
  const errors = [];
  if (body.length > issueBodyLimit) errors.push(`body has ${body.length} characters; maximum is ${issueBodyLimit}`);

  const { sections, unknown, duplicates } = parseSections(body);
  if (unknown.size) errors.push(`sections not in factory.yml: ${[...unknown].join(', ')}`);
  if (duplicates.size) errors.push(`duplicate sections: ${[...duplicates].join(', ')}`);
  const goal = (sections.get('goal') ?? []).filter(item => item.fenced || item.line.trim());
  if (goal.length !== 1 || goal[0].fenced) errors.push('## Goal must state one observable outcome on exactly one nonblank line');
  const acceptance = (sections.get('acceptance criteria') ?? []).filter(item => !item.fenced && item.line.trim());
  const criteria = acceptance.map(({ line }) => checklist.test(line) ? line.replace(checklist, '').trim() : undefined);
  const count = criteria.filter(item => item !== undefined).length;
  if (count < 1 || count > 3) errors.push(`## Acceptance criteria must have 1 to 3 checklist items; found ${count}`);
  if (criteria.some(item => !item || !/^\S.*\sExpected:\s+\S/.test(item))) {
    errors.push('each acceptance criterion must be one checklist line ending with Expected: <observable result>');
  }
  const acceptanceText = acceptance.map(({ line }) => line).join('\n');
  if (acceptanceText.includes('packages/workflow-kit/') &&
      (acceptanceText.includes('.dagu/vendor/workflow-kit/') || /\bre-vendor(?:s|ed|ing)?\b/i.test(acceptanceText))) {
    errors.push('## Acceptance criteria combine a kit change with its re-vendor. See packages/workflow-kit/README.md#vendoring: file separate issues and make the re-vendor issue blocked by the kit change.');
  }
  return errors;
}
