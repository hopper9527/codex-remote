import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../entry/src/main/ets');
const outputRoot = await mkdtemp(join(tmpdir(), 'codex-remote-projects-'));
after(() => rm(outputRoot, { recursive: true, force: true }));
for (const relative of ['model/Types', 'presentation/ProjectNavigation']) {
  const source = await readFile(join(sourceRoot, relative + '.ts'), 'utf8');
  const javascript = stripTypeScriptTypes(source, { mode: 'strip' }).replace(
    /from\s+(['"])(\.[^'"]+)\1/g,
    (_match, quote, specifier) => `from ${quote}${specifier}.mjs${quote}`
  );
  const output = join(outputRoot, relative + '.mjs');
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, javascript, 'utf8');
}
const { projectThreads, projectItems, newThreadTarget } =
  await import(pathToFileURL(join(outputRoot, 'presentation/ProjectNavigation.mjs')).href);

const threads = Object.freeze([
  Object.freeze({ id: 'one', title: 'Build', cwd: '/work/app', project: 'app', projectId: 'p1' }),
  Object.freeze({ id: 'two', title: 'Review', cwd: '/work/app/nested', project: 'app', projectId: 'p1' }),
  Object.freeze({ id: 'other-project', title: 'Another', cwd: '/work/app', project: 'app', projectId: 'p2' }),
  Object.freeze({ id: 'ordinary', title: 'General', cwd: '/work/app', project: 'app', projectId: '' }),
]);
const projects = Object.freeze([
  Object.freeze({ id: 'empty', cwd: '/empty', name: 'Empty', rootPaths: ['/empty'] }),
  Object.freeze({ id: 'p1', cwd: '/work/app', name: 'app', rootPaths: ['/work/app', '/work/second'] }),
  Object.freeze({ id: 'p2', cwd: '/work/app', name: 'app', rootPaths: ['/work/app'] }),
]);

test('all conversations include ordinary and project conversations', () => {
  assert.deepEqual(projectThreads(threads).map(item => item.id), ['one', 'two', 'other-project', 'ordinary']);
});

test('project membership uses desktop project identity despite same names or shared directories', () => {
  assert.deepEqual(projectThreads(threads, 'p1').map(item => item.id), ['one', 'two']);
  assert.deepEqual(projectThreads(threads, 'p2').map(item => item.id), ['other-project']);
  assert.deepEqual(projectThreads(threads, 'empty'), []);
  assert.deepEqual(projectThreads(threads, 'missing'), []);
});

test('search remains within the selected project', () => {
  assert.deepEqual(projectThreads(threads, 'p1', ' REVIEW ').map(item => item.id), ['two']);
  assert.deepEqual(projectThreads(threads, 'p1', 'General'), []);
});

test('saved empty projects remain selectable and counts exclude ordinary conversations', () => {
  assert.deepEqual(projectItems(projects, threads).map(item => [item.id, item.threadCount]), [
    ['empty', 0], ['p1', 2], ['p2', 1],
  ]);
  assert.deepEqual(projectItems(projects, threads, 'EMPTY').map(item => item.id), ['empty']);
  assert.equal(projects[0].name, 'Empty');
});

test('project deduplication uses identity and preserves desktop order', () => {
  assert.deepEqual(projectItems([...projects, projects[1]], threads).map(item => item.id), ['empty', 'p1', 'p2']);
});

test('ordinary new conversations do not inherit the last selected project or directory', () => {
  const target = newThreadTarget(projects, '', '/work/previous');
  assert.equal(target.allowed, true);
  assert.equal(target.projectId, '');
  assert.equal(target.cwd, '');
});

test('project new conversations inherit their project identity and default directory', () => {
  assert.deepEqual({ ...newThreadTarget(projects, 'p1') }, { allowed: true, projectId: 'p1', cwd: '/work/app' });
  assert.deepEqual({ ...newThreadTarget(projects, 'empty') }, { allowed: true, projectId: 'empty', cwd: '/empty' });
});

test('multiple project roots can be selected without accepting an unrelated directory', () => {
  assert.equal(newThreadTarget(projects, 'p1', '/work/second').allowed, true);
  assert.equal(newThreadTarget(projects, 'p1', '/unrelated').allowed, false);
  assert.equal(newThreadTarget(projects, 'missing', '/work/app').allowed, false);
});

test('a project without roots remains readable but cannot create a conversation', () => {
  const rootless = { id: 'rootless', name: 'Rootless', cwd: '', rootPaths: [] };
  assert.deepEqual(projectItems([rootless], []).map(item => [item.id, item.threadCount]), [['rootless', 0]]);
  assert.equal(newThreadTarget([rootless], 'rootless').allowed, false);
  assert.equal(newThreadTarget([rootless], 'rootless', '/unrelated').allowed, false);
});
