'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

const dbMod = require('../worker/db');
const synth = require('./helpers/synth');
const { workerEnv } = require('../worker/env');

const WORKER = path.join(__dirname, '..', 'worker', 'worker.js');
const ENQUEUE = path.join(__dirname, '..', 'scripts', 'enqueue.js');
const CLI = path.join(__dirname, '..', 'worker', 'cli.js');

function env(dataDir, projectsRoot) {
  return workerEnv({
    REPEATABLE_DATA_DIR: dataDir,
    REPEATABLE_PROJECTS_ROOT: projectsRoot || path.join(dataDir, 'no-projects'),
    // Keeps the tests off the config of a real installation.
    CLAUDE_CONFIG_DIR: path.join(dataDir, 'claude')
  });
}

function enqueueSession(dataDir, sessionId, transcriptPath, cwd) {
  fs.mkdirSync(path.join(dataDir, 'queue'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'queue', sessionId + '.json'), JSON.stringify({
    session_id: sessionId,
    transcript_path: transcriptPath,
    cwd: cwd || synth.FAKE_CWD,
    reason: 'other'
  }));
}

test('worker drains the queue, indexes, clusters, and empties the queue', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpt-worker-'));
  const days = ['2026-07-01', '2026-07-08', '2026-07-15'];
  for (let i = 0; i < 3; i++) {
    const p = synth.writeTranscript(dir, 'w-' + i,
      synth.releaseNotesSession(i, days[i], '9.' + i + '.0', 'CHANGELOG.md', 'stable'));
    enqueueSession(dir, 'w-' + i, p);
  }
  const res = spawnSync(process.execPath, [WORKER], { env: env(dir), encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(res.status, 0);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'queue')), [], 'queue must be empty after a run');

  const database = dbMod.open(path.join(dir, 'repeatable.db'));
  assert.strictEqual(dbMod.clusterableSessions(database).length, 3);
  const clusters = dbMod.allClusters(database);
  assert.strictEqual(clusters.length, 1);
  assert.strictEqual(clusters[0].status, 'candidate');
  database.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a poison queue entry is consumed without looping and without crashing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpt-worker-'));
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'poison.json'), 'not json at all');
  const res = spawnSync(process.execPath, [WORKER], { env: env(dir), encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(res.status, 0);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'queue')), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the lock keeps a second worker out; removal lets it in', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpt-worker-'));
  const p = synth.writeTranscript(dir, 'lk-0', synth.unrelatedSession('2026-07-01', 'lock check'));
  enqueueSession(dir, 'lk-0', p);

  // Hold the lock (fresh mtime): the worker must exit WITHOUT draining.
  fs.mkdirSync(path.join(dir, 'worker.lock.d'), { recursive: true });
  let res = spawnSync(process.execPath, [WORKER], { env: env(dir), encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(res.status, 0);
  assert.strictEqual(fs.readdirSync(path.join(dir, 'queue')).length, 1, 'locked worker must not drain');

  // Release the lock: now it drains.
  fs.rmdirSync(path.join(dir, 'worker.lock.d'));
  res = spawnSync(process.execPath, [WORKER], { env: env(dir), encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(res.status, 0);
  assert.strictEqual(fs.readdirSync(path.join(dir, 'queue')).length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('deep sweep indexes discovered transcripts and reports remaining', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpt-worker-'));
  const projects = path.join(dir, 'projects');
  const projDir = path.join(projects, '-home-tester-fakerepo');
  const days = ['2026-07-01', '2026-07-08'];
  for (let i = 0; i < 2; i++) {
    synth.writeTranscript(projDir, 'deep-' + i,
      synth.releaseNotesSession(i, days[i], '10.' + i + '.0', 'CHANGELOG.md', 'stable'));
  }
  const res = spawnSync(process.execPath, [WORKER, '--deep'], { env: env(dir, projects), encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(res.status, 0);
  const database = dbMod.open(path.join(dir, 'repeatable.db'));
  assert.strictEqual(dbMod.clusterableSessions(database).length, 2);
  assert.strictEqual(dbMod.getMeta(database, 'deep_remaining'), '0');
  database.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// Windows: detached-process behavior is the one thing we refuse to claim
// until validated on real machines (README "Platform support", issue #8
// help wanted). CI observation backs the caution: this test passed on
// windows-latest Node 24 but failed on Node 22 in the same run. The
// other tests all run (and pass) on Windows.
test('enqueue-spawned worker survives its parent exiting (the #41577 answer)',
  { skip: process.platform === 'win32' ? 'Windows detach behavior not yet validated (issue #8)' : false },
  async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpt-worker-'));
  const p = synth.writeTranscript(dir, 'detach-0', synth.unrelatedSession('2026-07-01', 'detach check'));

  // A short-lived parent runs enqueue (real spawn enabled) and dies
  // immediately. The detached worker must finish indexing anyway.
  const parent = spawn(process.execPath, [ENQUEUE], {
    env: workerEnv({
      REPEATABLE_DATA_DIR: dir,
      REPEATABLE_PROJECTS_ROOT: path.join(dir, 'no-projects'),
      CLAUDE_CONFIG_DIR: path.join(dir, 'claude')
    }),
    stdio: ['pipe', 'ignore', 'ignore']
  });
  parent.stdin.write(JSON.stringify({
    session_id: 'detach-0',
    transcript_path: p,
    cwd: synth.FAKE_CWD,
    reason: 'other'
  }));
  parent.stdin.end();
  await new Promise((resolve) => parent.on('exit', resolve));

  // Parent is dead. Poll for the detached worker's output. The deadline
  // is generous because shared CI runners boot two cold node processes
  // (enqueue, then the nice-10 worker) under noisy-neighbor load.
  const deadline = Date.now() + 60000;
  let row = null;
  while (Date.now() < deadline) {
    try {
      const database = dbMod.open(path.join(dir, 'repeatable.db'));
      row = dbMod.getSession(database, 'detach-0');
      database.close();
      if (row) break;
    } catch (_) { /* db not created yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!row) {
    // Make a rare failure diagnosable: what did the detached pieces log?
    let diag = '';
    for (const f of ['logs/enqueue.log', 'logs/worker.log']) {
      try { diag += '\n--- ' + f + ' ---\n' + fs.readFileSync(path.join(dir, f), 'utf8'); } catch (_) { diag += '\n--- ' + f + ': absent ---'; }
    }
    try { diag += '\n--- queue ---\n' + fs.readdirSync(path.join(dir, 'queue')).join(','); } catch (_) { diag += '\n--- queue: absent ---'; }
    assert.fail('detached worker did not index after parent exit' + diag);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('cli status and pending read what the worker wrote', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpt-worker-'));
  const days = ['2026-07-01', '2026-07-08', '2026-07-15'];
  for (let i = 0; i < 3; i++) {
    const p = synth.writeTranscript(dir, 'cli-' + i,
      synth.releaseNotesSession(i, days[i], '11.' + i + '.0', 'CHANGELOG.md', 'stable'));
    enqueueSession(dir, 'cli-' + i, p);
  }
  spawnSync(process.execPath, [WORKER], { env: env(dir), encoding: 'utf8', timeout: 60000 });

  const status = JSON.parse(spawnSync(process.execPath, [CLI, 'status'],
    { env: env(dir), encoding: 'utf8', timeout: 30000 }).stdout);
  assert.strictEqual(status.ok, true);
  assert.strictEqual(status.sessions.indexed, 3);
  assert.strictEqual(status.candidates.length, 1);

  const pending = JSON.parse(spawnSync(process.execPath, [CLI, 'pending'],
    { env: env(dir), encoding: 'utf8', timeout: 30000 }).stdout);
  assert.strictEqual(pending.length, 1);
  assert.match(pending[0].fingerprint, /^[0-9a-f]{10,12}$/);

  const detail = JSON.parse(spawnSync(process.execPath, [CLI, 'cluster', '--fingerprint', pending[0].fingerprint],
    { env: env(dir), encoding: 'utf8', timeout: 30000 }).stdout);
  assert.strictEqual(detail.members.length, 3);
  assert.ok(Array.isArray(detail.members[0].prompts));
  assert.ok(Array.isArray(detail.members[0].tool_sequence));
  fs.rmSync(dir, { recursive: true, force: true });
});

// The per-project opt-out, end to end (#27).

const DAYS = ['2026-07-01', '2026-07-08', '2026-07-15'];

function enqueueFamily(dataDir, prefix, cwd) {
  DAYS.forEach((day, i) => {
    const lines = synth.releaseNotesSession(i, day, '12.' + i + '.0', 'CHANGELOG.md', 'stable');
    for (const line of lines) if (line.cwd) line.cwd = cwd;
    enqueueSession(dataDir, prefix + i, synth.writeTranscript(dataDir, prefix + i, lines), cwd);
  });
}

function runWorker(dataDir) {
  const res = spawnSync(process.execPath, [WORKER], { env: env(dataDir), encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(res.status, 0);
}

function cli(dataDir, ...args) {
  const res = spawnSync(process.execPath, [CLI, ...args], { env: env(dataDir), encoding: 'utf8', timeout: 60000 });
  return { code: res.status, out: JSON.parse(res.stdout) };
}

function writeConfig(dataDir, config) {
  fs.writeFileSync(path.join(dataDir, 'config.json'), typeof config === 'string' ? config : JSON.stringify(config));
}

test('an unreadable config.json stops all indexing until it is corrected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpt-worker-'));
  const broken = '{"ignore_projects": ["' + synth.FAKE_CWD + '",]}';
  writeConfig(dir, broken);
  enqueueFamily(dir, 'private-', synth.FAKE_CWD);
  enqueueFamily(dir, 'open-', '/home/tester/open');
  runWorker(dir);

  assert.strictEqual(fs.readdirSync(path.join(dir, 'queue')).length, 6, 'the queue is kept for later');
  const database = dbMod.open(path.join(dir, 'repeatable.db'));
  assert.strictEqual(database.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
  database.close();
  assert.match(fs.readFileSync(path.join(dir, 'logs', 'worker.log'), 'utf8'), /abort: .*config\.json.*[Nn]othing is indexed/);
  assert.strictEqual(fs.existsSync(path.join(dir, 'worker.lock.d')), false, 'the lock is released');

  // Everywhere the user looks says so, and nothing is written over the file.
  const status = cli(dir, 'status').out;
  assert.strictEqual(status.ok, false);
  assert.match(status.config_error, /config\.json/);
  assert.match(cli(dir, 'doctor').out.config_error, /config\.json/);
  for (const args of [['pending'], ['run'], ['run', '--deep'], ['config-get'],
    ['config-set', '--key', 'min_sessions', '--value', '4']]) {
    const res = cli(dir, ...args);
    assert.strictEqual(res.code, 2, args.join(' '));
    assert.match(res.out.error, /config\.json/, args.join(' '));
  }
  assert.strictEqual(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), broken);

  // Corrected: the kept queue is indexed, without the excluded project.
  writeConfig(dir, { ignore_projects: [synth.FAKE_CWD] });
  runWorker(dir);
  assert.deepStrictEqual(cli(dir, 'status').out.sessions, { indexed: 3, ignored: 3 });
  assert.strictEqual(cli(dir, 'doctor').out.config_error, null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a project that is excluded after it was indexed no longer shows anywhere', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpt-worker-'));
  enqueueFamily(dir, 'late-', synth.FAKE_CWD);
  runWorker(dir);
  const fp = cli(dir, 'pending').out[0].fingerprint;
  const draft = path.join(dir, 'draft.json');
  fs.writeFileSync(draft, JSON.stringify({ title: 'Weekly release notes' }));
  assert.strictEqual(cli(dir, 'save-proposal', '--fingerprint', fp, '--file', draft).code, 0);
  assert.strictEqual(cli(dir, 'proposal', '--fingerprint', fp).code, 0);

  const assertHidden = (when) => {
    const status = cli(dir, 'status').out;
    assert.deepStrictEqual(status.sessions, { ignored: 3 }, when);
    for (const list of ['candidates', 'forming', 'proposed', 'pushed']) assert.deepStrictEqual(status[list], [], when);
    assert.deepStrictEqual(cli(dir, 'pending').out, [], when);
    for (const command of ['cluster', 'proposal']) {
      const res = cli(dir, command, '--fingerprint', fp);
      assert.strictEqual(res.code, 2, command + ' ' + when);
      assert.match(res.out.error, /ignore_projects/, command + ' ' + when);
    }
  };
  cli(dir, 'config-set', '--key', 'ignore_projects', '--value', JSON.stringify([synth.FAKE_CWD]));
  assertHidden('before the next worker run');
  runWorker(dir);
  assertHidden('after the next worker run');
  cli(dir, 'mark', '--fingerprint', fp, '--status', 'pushed');
  assertHidden('once it is marked as pushed');

  // Nothing was deleted: off the list again, it all shows as before.
  cli(dir, 'config-set', '--key', 'ignore_projects', '--value', '[]');
  assert.strictEqual(cli(dir, 'status').out.pushed.length, 1);
  assert.strictEqual(cli(dir, 'cluster', '--fingerprint', fp).out.members[0].prompts.length, 2);
  assert.strictEqual(cli(dir, 'proposal', '--fingerprint', fp).code, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a cluster across projects goes on without the sessions of an excluded one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpt-worker-'));
  writeConfig(dir, { cross_project: true });
  // The open project's sessions sort first, so the cluster carries its name.
  enqueueFamily(dir, 'a-open-', '/home/tester/open');
  enqueueFamily(dir, 'b-private-', synth.FAKE_CWD);
  runWorker(dir);
  const before = cli(dir, 'pending').out;
  assert.strictEqual(before.length, 1);
  assert.strictEqual(before[0].sessions, 6);
  assert.strictEqual(before[0].project, '/home/tester/open');

  writeConfig(dir, { cross_project: true, ignore_projects: [synth.FAKE_CWD] });
  assert.deepStrictEqual(cli(dir, 'pending').out, [], 'hidden until it is built again');
  runWorker(dir);
  const after = cli(dir, 'pending').out;
  assert.strictEqual(after.length, 1);
  assert.deepStrictEqual(
    cli(dir, 'cluster', '--fingerprint', after[0].fingerprint).out.members.map((m) => m.session_id),
    ['a-open-0', 'a-open-1', 'a-open-2']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a deep sweep leaves out excluded projects and comes to an end', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpt-worker-'));
  const projects = path.join(dir, 'projects');
  // One session per folder, and one that started in the open project and
  // ended in the excluded one, which the session-end hook has seen.
  const visits = { open: ['/work/open'], hidden: ['/work/private'], moved: ['/work/open', '/work/private'] };
  for (const [id, cwds] of Object.entries(visits)) {
    synth.writeTranscript(path.join(projects, id), id,
      cwds.map((cwd, i) => synth.userLine('Prompt number ' + i, '2026-07-01', 9, i * 5, cwd)));
  }
  enqueueSession(dir, 'moved', path.join(projects, 'moved', 'moved.jsonl'), '/work/private');
  const deepRun = () => {
    const res = spawnSync(process.execPath, [WORKER, '--deep'], { env: env(dir, projects), encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(res.status, 0);
    const status = cli(dir, 'status').out;
    const database = dbMod.open(path.join(dir, 'repeatable.db'));
    const withPrompts = database.prepare('SELECT session_id FROM sessions WHERE prompts_json IS NOT NULL ORDER BY session_id').all();
    database.close();
    return { remaining: status.deep_remaining, withPrompts: withPrompts.map((r) => r.session_id) };
  };

  writeConfig(dir, { ignore_projects: ['/work/private'] });
  assert.deepStrictEqual(deepRun(), { remaining: '0', withPrompts: ['open'] });
  // Off the list again, the next sweep indexes the others as well.
  writeConfig(dir, {});
  assert.deepStrictEqual(deepRun(), { remaining: '0', withPrompts: ['hidden', 'moved', 'open'] });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('--data-dir decides which config and index a command uses', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpt-worker-'));
  const plugin = path.join(dir, 'plugin-data');
  enqueueFamily(plugin, 'flag-', synth.FAKE_CWD);
  // The environment points elsewhere, as it does for a command that a skill runs.
  const elsewhere = path.join(dir, 'elsewhere');
  const flag = ['--data-dir', plugin];
  cli(elsewhere, 'config-set', '--key', 'ignore_projects', '--value', JSON.stringify([synth.FAKE_CWD]), ...flag);
  assert.strictEqual(cli(elsewhere, 'run', ...flag).out.ok, true);
  assert.deepStrictEqual(cli(elsewhere, 'status', ...flag).out.sessions, { ignored: 3 });
  assert.strictEqual(fs.existsSync(elsewhere), false);
  // An empty value is an error, not a reason to use another folder.
  for (const empty of [['--data-dir', ''], ['--data-dir']]) {
    const res = cli(elsewhere, 'status', ...empty);
    assert.strictEqual(res.code, 2);
    assert.match(res.out.error, /--data-dir/);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('run says so when another worker holds the lock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpt-worker-'));
  assert.strictEqual(cli(dir, 'run').out.ok, true);
  fs.mkdirSync(path.join(dir, 'worker.lock.d'));
  const held = cli(dir, 'run', '--deep').out;
  assert.strictEqual(held.ok, false);
  assert.match(held.error, /another one is at work/);
  fs.rmdirSync(path.join(dir, 'worker.lock.d'));
  const free = cli(dir, 'run', '--deep').out;
  assert.strictEqual(free.ok, true);
  assert.strictEqual(free.error, null);
  fs.rmSync(dir, { recursive: true, force: true });
});
