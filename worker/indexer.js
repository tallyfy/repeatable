'use strict';

// Turns one transcript into one sessions row. Enforces the storage
// allowlist (PRIVACY.md): what goes into the row is redacted prompts,
// tool names + argument digests, timing, and counts. Nothing else.

const fs = require('fs');
const os = require('os');
const path = require('path');
const parser = require('./parser');
const redact = require('./redact');
const normalize = require('./normalize');
const minhash = require('./minhash');
const db = require('./db');

function projectKey(cwd) {
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : 'unknown';
}

function durationSeconds(startedAt, endedAt) {
  if (!startedAt || !endedAt) return 0;
  const a = Date.parse(startedAt);
  const b = Date.parse(endedAt);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.max(0, (b - a) / 1000);
}

// One spelling for a folder path, so that two can be compared: the home
// folder for a leading ~, and one separator at the end. On Windows either
// slash works and letter case makes no difference, as in the file system.
function folderKey(folder, rules) {
  const full = rules.join(folder.replace(/^~(?=[\\/]|$)/, () => os.homedir()), rules.sep);
  return rules === path.win32 ? full.toLowerCase() : full;
}

// Is this folder, or one above it, in ignore_projects? The separator at the
// end of both keys keeps /work/app from covering /work/app2. rules is the
// path module, so the tests can try the Windows rules on every platform.
function ignored(cwd, config, rules = path) {
  const list = (config && config.ignore_projects) || [];
  if (!cwd) return false;
  const key = folderKey(cwd, rules);
  return list.some((p) => p.length > 0 && key.startsWith(folderKey(p, rules)));
}

// The ids of the stored sessions that were in an excluded project. They can
// hold prompts from before the user excluded it, so whatever shows or
// compares sessions leaves these out.
function ignoredSessionIds(database, config) {
  return new Set(db.allSessionFolders(database)
    .filter((row) => ignored(row.folder, config))
    .map((row) => row.session_id));
}

// Index one session into the DB. entry: {session_id, transcript_path, cwd}
// Returns the stored status.
function indexSession(database, entry, config) {
  const sessionId = String(entry.session_id || '');
  if (!sessionId) return 'skipped';

  // A deep scan has no folder, so it keeps the one that is stored.
  const stored = db.getSession(database, sessionId);
  const storedCwd = (stored && stored.cwd) || null;
  const cwd = entry.cwd || storedCwd;

  const base = {
    session_id: sessionId,
    cwd,
    project: projectKey(cwd),
    transcript_path: entry.transcript_path || null
  };

  // A session can move between folders and end more than once. All of its
  // folders are stored, because one excluded folder is enough to leave the
  // session out, also when the user excludes it later.
  const wasInIgnoredProject = () =>
    db.sessionFolders(database, sessionId).some((folder) => ignored(folder, config));

  db.addSessionFolders(database, sessionId, [storedCwd, cwd].filter(Boolean));
  if (wasInIgnoredProject()) {
    db.upsertSession(database, Object.assign({}, base, { status: 'ignored' }));
    return 'ignored';
  }

  if (!entry.transcript_path) {
    db.upsertSession(database, Object.assign({}, base, { status: 'missing' }));
    return 'missing';
  }

  const parsed = parser.parseTranscript(entry.transcript_path);

  // Deep-scan entries have no cwd; the transcript itself carries one.
  if (!base.cwd && parsed.cwds.length > 0) {
    base.cwd = parsed.cwds[0];
    base.project = projectKey(base.cwd);
  }

  db.addSessionFolders(database, sessionId, [base.project, ...parsed.cwds]);
  if (wasInIgnoredProject()) {
    db.upsertSession(database, Object.assign({}, base, { status: 'ignored' }));
    return 'ignored';
  }

  if (parsed.status === 'missing' || parsed.status === 'parse_failed') {
    db.upsertSession(database, Object.assign({}, base, {
      status: parsed.status,
      started_at: parsed.startedAt,
      ended_at: parsed.endedAt,
      content_bytes: parsed.contentBytes,
      prompt_count: 0,
      tool_call_count: 0
    }));
    return parsed.status;
  }

  // ALLOWLIST enforcement point: only these fields leave the parser.
  const prompts = parsed.prompts.map((p) => redact.redactText(p));
  const toolSeq = parsed.toolCalls.map((c) => c.name);
  const toolCalls = parsed.toolCalls.map((c) => ({ name: c.name, digest: c.digest, ts: c.ts }));

  const trivialCfg = (config && config.trivial) || { min_prompts: 1, min_duration_seconds: 60 };
  const dur = durationSeconds(parsed.startedAt, parsed.endedAt);
  const isTrivial =
    prompts.length < trivialCfg.min_prompts ||
    (toolSeq.length === 0 && dur < trivialCfg.min_duration_seconds);

  let minhashJson = null;
  if (!isTrivial) {
    const normText = prompts.map((p) => normalize.normalizePrompt(p)).join(' | ');
    const sig = minhash.signature(normalize.shingles(normText, 3));
    minhashJson = sig ? JSON.stringify(sig) : null;
  }

  db.upsertSession(database, Object.assign({}, base, {
    status: isTrivial ? 'trivial' : 'indexed',
    started_at: parsed.startedAt,
    ended_at: parsed.endedAt,
    prompt_count: prompts.length,
    tool_call_count: toolSeq.length,
    content_bytes: parsed.contentBytes,
    prompts_json: JSON.stringify(prompts),
    toolseq_json: JSON.stringify({ seq: toolSeq, calls: toolCalls }),
    minhash_json: minhashJson
  }));
  return isTrivial ? 'trivial' : 'indexed';
}

// Should this transcript be (re)indexed? True when unknown or grown, and
// when an older version indexed it, which did not store the folders.
function needsIndexing(database, sessionId, transcriptPath) {
  const row = db.getSession(database, sessionId);
  if (!row || db.sessionFolders(database, sessionId).length === 0) return true;
  try {
    const size = fs.statSync(transcriptPath).size;
    return size > (row.content_bytes || 0);
  } catch (_) {
    return false;
  }
}

// Discover session JSONL files under the projects root (deep scan).
function discoverTranscripts(projectsRoot) {
  const found = [];
  let projectDirs = [];
  try {
    projectDirs = fs.readdirSync(projectsRoot);
  } catch (_) {
    return found;
  }
  for (const dir of projectDirs) {
    const full = path.join(projectsRoot, dir);
    let files = [];
    try {
      if (!fs.statSync(full).isDirectory()) continue;
      files = fs.readdirSync(full);
    } catch (_) {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue;
      const p = path.join(full, f);
      let mtime = 0;
      try {
        mtime = fs.statSync(p).mtimeMs;
      } catch (_) {
        continue;
      }
      found.push({
        session_id: f.slice(0, -'.jsonl'.length),
        transcript_path: p,
        project_dir: dir,
        mtime
      });
    }
  }
  found.sort((a, b) => a.mtime - b.mtime || (a.session_id < b.session_id ? -1 : 1));
  return found;
}

module.exports = { indexSession, needsIndexing, discoverTranscripts, ignored, ignoredSessionIds, projectKey };
