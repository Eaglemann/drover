import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadProject } from '../../src/config/project';
import { ONBOARD_BODY, ONBOARD_TITLE, onboardOffers, onboardTicket } from '../../src/engine/onboard';
import { teardown, tempProject } from './helpers';

// Onboarding a repo (onboard.ts; spec 12 "Onboarding a repo"; plan 5 P6): an offer line per repo without ARCHITECTURE.md, and a ticket
// of fixed text that goes through the normal flow.

afterEach(teardown);

const OFFER = (repo: string): string => `repo ${repo} has no ARCHITECTURE.md: the architecture file, the dependency rules and the decision records are off for it; `
  + `the scope fence still applies. To have them written in a ticket: drover project onboard shop --repo ${repo}`;

/** The fixture project with a third repo: api has a regular ARCHITECTURE.md, web has none, docs has a link of that name. */
function threeRepos() {
  const root = tempProject({ repos: { api: 'repos/api', web: 'repos/web', docs: 'repos/docs' } });
  writeFileSync(join(root, 'repos/api/ARCHITECTURE.md'), '# api\n');
  symlinkSync(join(root, 'repos/api/ARCHITECTURE.md'), join(root, 'repos/docs/ARCHITECTURE.md'));
  return loadProject(root);
}

test('a repo without ARCHITECTURE.md gets an offer, one with it none, a link counts as none', () => {
  const config = threeRepos();
  expect(onboardOffers(config)).toEqual([expect.stringMatching(/^repo web has no ARCHITECTURE\.md: .* drover project onboard shop --repo web$/), expect.stringMatching(/^repo docs has no/)]);
  expect(onboardOffers(config)).toEqual([OFFER('web'), OFFER('docs')]); // the exact text
});

test('a folder named ARCHITECTURE.md counts as none, and a project whose repos all have the file gets no offer', () => {
  const root = tempProject();
  writeFileSync(join(root, 'repos/api/ARCHITECTURE.md'), '');
  mkdirSync(join(root, 'repos/web/ARCHITECTURE.md'));
  expect(onboardOffers(loadProject(root))).toEqual([OFFER('web')]);
  const all = tempProject();
  for (const r of ['api', 'web']) writeFileSync(join(all, 'repos', r, 'ARCHITECTURE.md'), '');
  expect(onboardOffers(loadProject(all))).toEqual([]);
});

test('the onboarding ticket is fixed text with the repo in it', () => {
  const config = loadProject(tempProject());
  expect(onboardTicket(config, 'web')).toEqual({ key: 'ONBOARD-web', title: 'Onboard web: ARCHITECTURE.md and dependency rules', body: ONBOARD_BODY('web') });
  expect(ONBOARD_TITLE('web')).toBe('Onboard web: ARCHITECTURE.md and dependency rules');
  expect(ONBOARD_BODY('web')).toContain('Describe what is, not what should be');
  expect(ONBOARD_BODY('web')).toBe('Write ARCHITECTURE.md at the top of the repo web, from the code as it is: its layers and modules, which may depend on which, the main entities, '
    + 'the patterns in use, and a "never do" list. Where the repo is TypeScript or JavaScript, also add dependency-cruiser as a dev dependency and a .dependency-cruiser.cjs that '
    + 'expresses the "may depend on" part; where it is Python, import-linter and a .importlinter. Describe what is, not what should be: a rule the code breaks today is listed as a '
    + 'known exception, not enforced. Every one of these files is an important change (architecture, dependencies): declare each in the spec.');
  expect(() => onboardTicket(config, 'nope')).toThrow('unknown repo nope; repos: api, web');
  expect(() => onboardTicket(config, 'nope')).toThrow(expect.objectContaining({ code: 'unknown_repo' }));
  // A name that is no repo's own key of the config is unknown, whatever an object has by itself.
  expect(() => onboardTicket(config, 'constructor')).toThrow('unknown repo constructor; repos: api, web');
});

test('a repo that has ARCHITECTURE.md gets no onboarding ticket; one with a link of that name does', () => {
  const config = threeRepos();
  expect(() => onboardTicket(config, 'api')).toThrow(expect.objectContaining({ code: 'bad_state', message: 'repo api already has ARCHITECTURE.md' }));
  expect(onboardTicket(config, 'docs').key).toBe('ONBOARD-docs');
});

// Fix round 1: a repo path that cannot be looked into (it became a file, or a folder above it lost its search permission since the
// config was read) is "no file" for the offer, never an error; the onboarding ticket of such a repo is refused with a fixed text.
test('a repo path that is a file, or under a folder that cannot be searched, is offered and its onboarding ticket refused with a fixed text', () => {
  const root = tempProject();
  const config = loadProject(root);
  rmSync(join(root, 'repos/web'), { recursive: true });
  writeFileSync(join(root, 'repos/web'), ''); // ENOTDIR
  expect(onboardOffers(config)).toEqual([OFFER('api'), OFFER('web')]);
  expect(() => onboardTicket(config, 'web')).toThrow(expect.objectContaining({ code: 'bad_state', message: 'the folder of repo web cannot be read' }));
  expect(onboardTicket(config, 'api').key).toBe('ONBOARD-api');
  writeFileSync(join(root, 'repos/api/ARCHITECTURE.md'), '');
  chmodSync(join(root, 'repos'), 0o000); // EACCES
  try {
    expect(onboardOffers(config)).toEqual([OFFER('api'), OFFER('web')]);
    expect(() => onboardTicket(config, 'api')).toThrow(expect.objectContaining({ code: 'bad_state', message: 'the folder of repo api cannot be read' }));
  } finally {
    chmodSync(join(root, 'repos'), 0o755);
  }
  expect(onboardOffers(config)).toEqual([OFFER('web')]);
});
