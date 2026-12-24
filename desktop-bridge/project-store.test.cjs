'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { ThreadStore } = require('./thread-store.cjs');

const prefix = process.platform === 'win32' ? 'C:' : '';
function fixture(t, modern = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-project-store-'));
  fs.mkdirSync(path.join(root, 'sessions'));
  const rollout = path.join(root, 'sessions', 'empty.jsonl'); fs.writeFileSync(rollout, '');
  const file = path.join(root, 'state_5.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE threads(id TEXT, name TEXT, title TEXT, cwd TEXT, updated_at INTEGER, archived INTEGER,
    rollout_path TEXT, history_mode TEXT, source TEXT${modern ? ', project_id TEXT' : ''});`);
  if (modern) db.exec(`CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,position INTEGER,created_at_ms INTEGER);
    CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT);`);
  const addThread = (projectId = null, cwd = prefix + '/fixture/main') => {
    const id = randomUUID();
    db.prepare(`INSERT INTO threads VALUES(${Array(modern ? 10 : 9).fill('?').join(',')})`).run(
      id, '', 'Synthetic', cwd, 100, 0, rollout, 'paginated', 'cli', ...(modern ? [projectId] : []));
    return id;
  };
  const close = () => db.close();
  t.after(() => { try { db.close(); } catch {} });
  return { root, file, db, addThread, close };
}

test('real projects include empty projects in saved order and do not infer identities from historical directories', async t => {
  const { root, file, db, addThread, close } = fixture(t);
  db.exec(`INSERT INTO projects VALUES('project_a','Saved project',2,1),('project_b','Empty project',1,2),('project_c','No roots',3,3);
    INSERT INTO project_roots VALUES('project_a',1,'${prefix}/fixture/extra'),('project_a',0,'${prefix}/fixture/main'),
      ('project_b',0,'${prefix}/fixture/empty'),('project_a',2,'relative'),('project_a',3,'${prefix}/fixture/main');`);
  const linked = addThread('project_a'), sameDirectory = addThread(null), other = addThread(null, '/unrelated/history');
  close(); const before = fs.readFileSync(file);
  const store = new ThreadStore({ codexHome: root }); t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  assert.deepEqual(store.projects(), [
    { id: 'project_b', name: 'Empty project', cwd: prefix + '/fixture/empty', rootPaths: [prefix + '/fixture/empty'] },
    { id: 'project_a', name: 'Saved project', cwd: prefix + '/fixture/main', rootPaths: [prefix + '/fixture/main', prefix + '/fixture/extra'] },
    { id: 'project_c', name: 'No roots', cwd: '', rootPaths: [] },
  ]);
  assert.equal(store.get(linked).projectId, 'project_a');
  assert.equal(store.get(sameDirectory).projectId, null);
  assert.equal(store.get(other).projectId, null);
  assert.equal(store.list().find(row => row.id === linked).projectId, 'project_a');
  assert.equal((await store.history(linked)).projectId, 'project_a');
  assert.deepEqual(fs.readFileSync(file), before);
});

test('legacy desktop memberships resolve only through matching local project identities and roots', t => {
  const { root, db, addThread, close } = fixture(t);
  db.exec(`INSERT INTO projects VALUES('canonical_a','Saved',0,1),('canonical_b','Other',1,2);
    INSERT INTO project_roots VALUES('canonical_a',0,'${prefix}/fixture/main'),('canonical_b',0,'${prefix}/fixture/other');`);
  const migrated = addThread(), projectless = addThread(), unmatched = addThread(), canonical = addThread('canonical_b');
  close();
  const state = {
    'local-projects': { legacy_a: { rootPaths: [prefix + '/fixture/main'] }, legacy_wrong: { rootPaths: ['/wrong/root'] } },
    'app-server-project-id-by-legacy-project-id-by-host': { host: { legacy_a: 'canonical_a', legacy_wrong: 'canonical_a' } },
    'thread-project-assignments': Object.fromEntries([[migrated, 'legacy_a'], [projectless, 'legacy_a'], [unmatched, 'legacy_wrong'], [canonical, 'legacy_a']]
      .map(([id, projectId]) => [id, { projectKind: 'local', projectId }])),
    'projectless-thread-ids': [projectless],
  };
  const file = path.join(root, '.codex-global-state.json'); fs.writeFileSync(file, JSON.stringify(state));
  const before = fs.readFileSync(file);
  const store = new ThreadStore({ codexHome: root }); t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  assert.equal(store.get(migrated).projectId, 'canonical_a');
  assert.equal(store.get(projectless).projectId, null);
  assert.equal(store.get(unmatched).projectId, null);
  assert.equal(store.get(canonical).projectId, 'canonical_b', 'canonical persisted membership takes precedence');
  assert.deepEqual(fs.readFileSync(file), before);
  fs.writeFileSync(file, '{invalid');
  assert.equal(store.get(migrated).projectId, null, 'corrupt metadata fails without attaching an inferred project');
});

test('old history schemas remain readable and expose null membership without fabricating projects', async t => {
  const { root, addThread, close } = fixture(t, false);
  const id = addThread(); close();
  const store = new ThreadStore({ codexHome: root }); t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  assert.deepEqual(store.projects(), []);
  assert.equal(store.list()[0].projectId, null);
  assert.equal(store.get(id).projectId, null);
  assert.equal((await store.history(id)).projectId, null);
});
