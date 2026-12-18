import { isAbsolute, join, resolve } from 'node:path';
import { directory, EXIT, pin, requireThat } from './runtime.mjs';
import { oid, readFile } from './lane.mjs';
import { git, prefix, verifyRelease } from './distribution.mjs';

export const upgradeLabel = 'kit-upgrade';

// The caller supplies a worker-owned staging directory, never a URL/path from
// GitHub or a candidate. Read the actual payload as this worker on every check.
export function publicationRelease(source, publication) {
  requireThat(oid.test(publication), 'Expected a full stable publication commit');
  requireThat(git(source, ['rev-parse', '--verify', `${publication}^{commit}`]).trim() === publication,
    'Stable publication must identify a commit');
  const record = JSON.parse(git(source, ['show', `${publication}:${prefix}stable.json`]));
  const files = verifyRelease(source, record);
  git(source, ['merge-base', '--is-ancestor', record.sourceCommit, publication]);
  return { repo: source, sha: record.sourceCommit, files };
}

export function upgradeAdmission(dir, repo, number, body) {
  const refs = typeof body === 'string' ? [...body.matchAll(/^Workflow-kit publication: (.*)$/gm)] : [];
  const publication = refs[0]?.[1];
  if (refs.length !== 1 || !oid.test(publication)) return { hold: 'Specify one full Workflow-kit publication commit in the issue.' };
  if (!dir || !isAbsolute(dir)) return { hold: 'Configure an absolute KIT_UPGRADE_DIR in the worker.' };
  let grant;
  try {
    const grants = join(dir, ...repo.toLowerCase().split('/'));
    directory(grants);
    grant = JSON.parse(readFile(join(grants, `${number}.json`), 4096));
  } catch {
    return { hold: 'Stage a readable worker authorization for this repository and issue.' };
  }
  if (grant?.publication !== publication || typeof grant?.version !== 'string' || !pin.test(grant.version)) {
    return { hold: 'Correct the worker authorization to match the issue publication and its full source pin.' };
  }
  const source = resolve(dir, 'a4s.git');
  try {
    directory(source);
    requireThat(git(source, ['rev-parse', '--absolute-git-dir']).trim() === source &&
      git(source, ['rev-parse', '--is-bare-repository']).trim() === 'true', 'Expected a staged bare repository');
  } catch {
    return { hold: 'Restore worker access to the staged a4s.git bare repository.' };
  }
  try {
    const release = publicationRelease(source, publication);
    requireThat(`a4s@${release.sha}` === grant.version, 'Release source pin mismatch', EXIT.unavailable);
  } catch {
    return { hold: 'Re-stage the authorized publication and its objects; verify the release record, payload digest, and source pin.' };
  }
  return { release: { source, publication, version: grant.version } };
}
