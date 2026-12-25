'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dbMod = require('../worker/db');
const indexer = require('../worker/indexer');
const configMod = require('../worker/config');
const synth = require('./helpers/synth');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rpt-idx-'));
}

const CONFIG = configMod.DEFAULTS;

test('indexing enforces the storage allowlist at the database level', () => {
  const dir = tmp();
  const dbPath = path.join(dir, 'repeatable.db');
  const database = dbMod.open(dbPath);

  const lines = synth.releaseNotesSession(1, '2026-07-01', '2.14.1', '/home/tester/fakerepo/CHANGELOG.md', 'stable');
  const tPath = synth.writeTranscript(dir, 's-allow', lines);
  const status = indexer.indexSession(database, { session_id: 's-allow', transcript_path: tPath, cwd: synth.FAKE_CWD }, CONFIG);
  assert.strictEqual(status, 'indexed');
  database.close();

  // The strongest possible check: the planted markers must not appear
  // anywhere in the raw database bytes (including WAL).
  let raw = fs.readFileSync(dbPath, 'latin1');
  try { raw += fs.readFileSync(dbPath + '-wal', 'latin1'); } catch (_) { /* no wal */ }
  assert.ok(!raw.includes('TOOL-RESULT-NEVER-STORED'), 'tool results leaked into the DB');
  assert.ok(!raw.includes('ASSISTANT-TEXT-NEVER-STORED'), 'assistant text leaked into the DB');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('planted secrets in prompts are stored as REDACTED', () => {
  const dir = tmp();
  const database = dbMod.open(path.join(dir, 'repeatable.db'));
  const lines = [
    synth.userLine('Deploy using token ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE1234 to production', '2026-07-01', 9, 0),
    synth.assistantLine('Bash', { command: 'true' }, '2026-07-01', 9, 1)
  ];
  const tPath = synth.writeTranscript(dir, 's-secret', lines);
  indexer.indexSession(database, { session_id: 's-secret', transcript_path: tPath, cwd: synth.FAKE_CWD }, CONFIG);
  const row = dbMod.getSession(database, 's-secret');
  const prompts = JSON.parse(row.prompts_json);
  assert.ok(prompts[0].includes('[REDACTED]'));
  assert.ok(!prompts[0].includes('ghp_FAKE'));
  database.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('trivial sessions are filtered from clustering', () => {
  const dir = tmp();
  const database = dbMod.open(path.join(dir, 'repeatable.db'));
  // No prompts at all -> trivial
  const lines = [synth.assistantLine('Read', {}, '2026-07-01', 9, 0)];
  const tPath = synth.writeTranscript(dir, 's-trivial', lines);
  const status = indexer.indexSession(database, { session_id: 's-trivial', transcript_path: tPath, cwd: synth.FAKE_CWD }, CONFIG);
  assert.strictEqual(status, 'trivial');
  assert.strictEqual(dbMod.clusterableSessions(database).length, 0);
  database.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ignored projects are never indexed for clustering', () => {
  const dir = tmp();
  const database = dbMod.open(path.join(dir, 'repeatable.db'));
  const lines = synth.releaseNotesSession(1, '2026-07-01', '2.14.1', 'CHANGELOG.md', 'stable');
  const tPath = synth.writeTranscript(dir, 's-ignored', lines);
  const config = Object.assign({}, CONFIG, { ignore_projects: ['/home/tester/fakerepo'] });
  const status = indexer.indexSession(database, { session_id: 's-ignored', transcript_path: tPath, cwd: synth.FAKE_CWD }, config);
  assert.strictEqual(status, 'ignored');
  const row = dbMod.getSession(database, 's-ignored');
  assert.strictEqual(row.prompts_json, null, 'ignored sessions must store no prompt content');
  database.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// Which folders an entry of ignore_projects covers. The Windows cases run on
// every platform, with Node's own Windows path rules.
const HOME = os.homedir();
const COVERS = [
  // [entry, folder of the session, covered?]
  ['/work/private', '/work/private', true],
  ['/work/private', '/work/private/sub/deeper', true],
  ['/work/private/', '/work/private', true],
  ['/work/private/', '/work/private/sub', true],
  ['/work//private/', '/work/private', true],
  ['/work/app', '/work/app2', false],
  ['/work/app/', '/work/app2', false],
  ['/work/app', '/work', false],
  ['/', '/work/app', true],
  ['~', path.join(HOME, 'anything'), true],
  ['~/private', path.join(HOME, 'private'), true],
  ['~/private/', path.join(HOME, 'private', 'sub'), true],
  ['~/private', path.join(HOME, 'private2'), false],
  ['~other/private', path.join(HOME, 'private'), false],
  ['', '/work/app', false]
];
const COVERS_WINDOWS = [
  ['C:\\work\\private', 'C:\\work\\private', true],
  ['C:\\work\\private', 'C:\\work\\private\\sub', true],
  ['C:\\work\\private\\', 'C:\\work\\private', true],
  ['C:/work/private', 'C:\\work\\private\\sub', true],
  ['c:\\Work\\Private', 'C:\\work\\private', true],
  ['C:\\work\\app', 'C:\\work\\app2', false],
  ['C:\\work', 'D:\\work', false],
  ['C:', 'C:\\work', true],
  ['C:\\', 'C:\\work', true],
  ['\\\\server\\share\\private', '\\\\server\\share\\private\\sub', true],
  ['\\\\server\\share\\app', '\\\\server\\share\\app2', false],
  ['~\\private', path.win32.join(HOME, 'private', 'sub'), true],
  ['~/private', path.win32.join(HOME, 'private'), true]
];

test('an excluded path covers that folder and what is under it, and nothing beside it', () => {
  for (const [entry, cwd, covered] of COVERS) {
    assert.strictEqual(indexer.ignored(cwd, { ignore_projects: [entry] }), covered,
      JSON.stringify(entry) + ' and ' + cwd);
  }
  assert.strictEqual(indexer.ignored('/work/b', { ignore_projects: ['/work/a', '/work/b/'] }), true);
  assert.strictEqual(indexer.ignored(null, { ignore_projects: ['/'] }), false);
});

test('an excluded Windows path works with either slash and any letter case', () => {
  for (const [entry, cwd, covered] of COVERS_WINDOWS) {
    assert.strictEqual(indexer.ignored(cwd, { ignore_projects: [entry] }, path.win32), covered,
      JSON.stringify(entry) + ' and ' + cwd);
  }
});

test('a session that was in an excluded project at any time is ignored', () => {
  const dir = tmp();
  const database = dbMod.open(path.join(dir, 'repeatable.db'));
  const visited = ['/work/start', '/work/middle', '/work/end'];
  const lines = visited.map((cwd, i) => synth.userLine('Prompt number ' + i, '2026-07-01', 9, i * 5, cwd));
  const tPath = synth.writeTranscript(dir, 's-moved', lines);
  // The session-end hook knows the last folder, a deep scan knows none.
  for (const cwd of ['/work/end', null]) {
    for (const folder of visited) {
      const entry = { session_id: cwd + ' ' + folder, transcript_path: tPath, cwd };
      const found = (excluded) => indexer.ignoredSessionIds(database, { ignore_projects: [excluded] }).has(entry.session_id);
      const config = Object.assign({}, CONFIG, { ignore_projects: [folder] });
      assert.strictEqual(indexer.indexSession(database, entry, config), 'ignored', entry.session_id);
      assert.strictEqual(dbMod.getSession(database, entry.session_id).prompts_json, null);
      // Control: with nothing excluded the same session is indexed, and it is
      // still found when one of its folders is excluded later.
      assert.strictEqual(indexer.indexSession(database, entry, CONFIG), 'indexed');
      assert.deepStrictEqual(visited.map(found), [true, true, true]);
      assert.strictEqual(found('/work/other'), false);
      assert.strictEqual(indexer.needsIndexing(database, entry.session_id, tPath), false);
      // An older version stored no more than sessions.project, so a deep scan
      // reads such a session again.
      database.exec('DELETE FROM session_folders');
      assert.deepStrictEqual(visited.map(found), visited.map((v) => v === (cwd || '/work/start')));
      assert.strictEqual(indexer.needsIndexing(database, entry.session_id, tPath), true);
    }
  }
  database.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a folder that only the hook reported still counts when the session goes on elsewhere', () => {
  const dir = tmp();
  const database = dbMod.open(path.join(dir, 'repeatable.db'));
  const tPath = synth.writeTranscript(dir, 's-back',
    [synth.userLine('Prompt number 1', '2026-07-01', 9, 0, '/work/open')]);
  const config = Object.assign({}, CONFIG, { ignore_projects: ['/work/private'] });
  const end = (cwd) => indexer.indexSession(database, { session_id: 's-back', transcript_path: tPath, cwd }, config);
  assert.strictEqual(end('/work/private'), 'ignored');
  assert.strictEqual(end('/work/open'), 'ignored');
  assert.strictEqual(end(null), 'ignored');
  assert.strictEqual(dbMod.getSession(database, 's-back').prompts_json, null);
  // Left out before anything looks at the transcript, or this would be 'missing'.
  const unread = { session_id: 's-unread', transcript_path: null, cwd: '/work/private' };
  assert.strictEqual(indexer.indexSession(database, unread, config), 'ignored');
  database.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('reading a session again keeps the folder that an older version stored', () => {
  const dir = tmp();
  const database = dbMod.open(path.join(dir, 'repeatable.db'));
  const tPath = synth.writeTranscript(dir, 's-old',
    [0, 5].map((minute) => synth.userLine('Prompt number ' + minute, '2026-07-01', 9, minute, '/work/open')));
  const read = (cwd) => indexer.indexSession(database, { session_id: 's-old', transcript_path: tPath, cwd }, CONFIG);
  // Read again by a deep scan, which has no folder, or by the hook.
  for (const [cwd, project] of [[null, '/work/private'], ['/work/open', '/work/open']]) {
    read('/work/private');
    database.exec('DELETE FROM session_folders');
    read(cwd);
    assert.strictEqual(dbMod.getSession(database, 's-old').project, project);
    assert.deepStrictEqual([...indexer.ignoredSessionIds(database, { ignore_projects: ['/work/private'] })], ['s-old']);
  }
  database.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('grown transcripts are re-indexed; unchanged ones are not', () => {
  const dir = tmp();
  const database = dbMod.open(path.join(dir, 'repeatable.db'));
  const lines = synth.releaseNotesSession(1, '2026-07-01', '2.14.1', 'CHANGELOG.md', 'stable');
  const tPath = synth.writeTranscript(dir, 's-grow', lines);
  indexer.indexSession(database, { session_id: 's-grow', transcript_path: tPath, cwd: synth.FAKE_CWD }, CONFIG);
  assert.strictEqual(indexer.needsIndexing(database, 's-grow', tPath), false);
  // Session resumes: transcript grows
  fs.appendFileSync(tPath, JSON.stringify(synth.userLine('One more follow-up request please', '2026-07-01', 10, 0)) + '\n');
  assert.strictEqual(indexer.needsIndexing(database, 's-grow', tPath), true);
  indexer.indexSession(database, { session_id: 's-grow', transcript_path: tPath, cwd: synth.FAKE_CWD }, CONFIG);
  const row = dbMod.getSession(database, 's-grow');
  assert.strictEqual(JSON.parse(row.prompts_json).length, 3);
  database.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('deep-scan entries pick up cwd from the transcript itself', () => {
  const dir = tmp();
  const database = dbMod.open(path.join(dir, 'repeatable.db'));
  const lines = synth.releaseNotesSession(1, '2026-07-01', '2.14.1', 'CHANGELOG.md', 'stable');
  const tPath = synth.writeTranscript(dir, 's-deep', lines);
  indexer.indexSession(database, { session_id: 's-deep', transcript_path: tPath, cwd: null }, CONFIG);
  const row = dbMod.getSession(database, 's-deep');
  assert.strictEqual(row.project, synth.FAKE_CWD);
  database.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('discoverTranscripts finds jsonl files sorted by mtime', () => {
  const dir = tmp();
  const proj = path.join(dir, 'projects', '-home-tester-fakerepo');
  synth.writeTranscript(proj, 'newer', synth.unrelatedSession('2026-07-02', 'cache bug'));
  synth.writeTranscript(proj, 'older', synth.unrelatedSession('2026-07-01', 'login bug'));
  const older = path.join(proj, 'older.jsonl');
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(older, past, past);
  const found = indexer.discoverTranscripts(path.join(dir, 'projects'));
  assert.deepStrictEqual(found.map((f) => f.session_id), ['older', 'newer']);
  fs.rmSync(dir, { recursive: true, force: true });
});
