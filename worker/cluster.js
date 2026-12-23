'use strict';

// Clustering: LSH candidate pairs -> pair acceptance (prompt Jaccard AND
// tool-sequence similarity) -> union-find -> qualification -> persistence.
//
// v1 recomputes the full clustering every worker run. Simple, and
// deterministic by construction: sessions are processed in sorted order
// and every tie-break is lexicographic. Incremental clustering is a later
// optimization and must produce identical output.
//
// Fingerprint stability: a cluster's fingerprint is computed from its
// medoid when the row is first persisted in a non-forming state, then
// FROZEN. Fresh computations are matched back to existing rows by member
// overlap, so growth never changes identity (Tallyfy dedupe keys off it).

const crypto = require('crypto');
const db = require('./db');
const minhash = require('./minhash');
const toolseq = require('./toolseq');
const normalize = require('./normalize');
const indexer = require('./indexer');

const FROZEN_STATUSES = new Set(['candidate', 'proposed', 'pushed', 'dismissed']);
const STATUS_PRIORITY = { pushed: 5, proposed: 4, dismissed: 3, candidate: 2, forming: 1 };

function parseSessionRow(row) {
  let sig = null;
  let seq = [];
  let prompts = [];
  try { sig = row.minhash_json ? JSON.parse(row.minhash_json) : null; } catch (_) { sig = null; }
  try { seq = row.toolseq_json ? (JSON.parse(row.toolseq_json).seq || []) : []; } catch (_) { seq = []; }
  try { prompts = row.prompts_json ? JSON.parse(row.prompts_json) : []; } catch (_) { prompts = []; }
  return {
    sessionId: row.session_id,
    project: row.project || 'unknown',
    startedAt: row.started_at || row.ended_at || null,
    sig,
    seq,
    prompts
  };
}

function dayOf(iso) {
  return typeof iso === 'string' && iso.length >= 10 ? iso.slice(0, 10) : null;
}

// Union-find
function makeUF(ids) {
  const parent = new Map();
  for (const id of ids) parent.set(id, id);
  function find(x) {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r);
    let c = x;
    while (parent.get(c) !== c) {
      const next = parent.get(c);
      parent.set(c, r);
      c = next;
    }
    return r;
  }
  function union(a, b) {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    // Deterministic: smaller id becomes root
    if (ra < rb) parent.set(rb, ra);
    else parent.set(ra, rb);
  }
  return { find, union };
}

// Compute groups from indexed sessions. Returns [{members: [sessionId],
// days: n, qualified: bool, medoidId, project}] sorted by first member.
function computeGroups(sessionRows, config) {
  const sessions = sessionRows
    .map(parseSessionRow)
    .filter((s) => s.sig)
    .sort((a, b) => (a.sessionId < b.sessionId ? -1 : 1));

  const byId = new Map(sessions.map((s) => [s.sessionId, s]));

  // LSH buckets
  const buckets = new Map();
  for (const s of sessions) {
    for (const key of minhash.bandKeys(s.sig)) {
      const scoped = (config.cross_project ? '' : s.project + '\u0000') + key;
      if (!buckets.has(scoped)) buckets.set(scoped, []);
      buckets.get(scoped).push(s.sessionId);
    }
  }

  // Candidate pairs (deduped, ordered)
  const pairs = new Set();
  for (const ids of buckets.values()) {
    if (ids.length < 2) continue;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = ids[i] < ids[j] ? ids[i] : ids[j];
        const b = ids[i] < ids[j] ? ids[j] : ids[i];
        if (a !== b) pairs.add(a + '\u0000' + b);
      }
    }
  }

  // Pair acceptance + union
  const uf = makeUF(sessions.map((s) => s.sessionId));
  const thJac = config.similarity.prompt_jaccard;
  const thSeq = config.similarity.tool_sequence;
  const sortedPairs = Array.from(pairs).sort();
  for (const key of sortedPairs) {
    const [ida, idb] = key.split('\u0000');
    const a = byId.get(ida);
    const b = byId.get(idb);
    if (!a || !b) continue;
    if (!config.cross_project && a.project !== b.project) continue;
    if (minhash.estJaccard(a.sig, b.sig) < thJac) continue;
    if (toolseq.similarity(a.seq, b.seq) < thSeq) continue;
    uf.union(ida, idb);
  }

  // Collect groups of size >= 2
  const groupsByRoot = new Map();
  for (const s of sessions) {
    const root = uf.find(s.sessionId);
    if (!groupsByRoot.has(root)) groupsByRoot.set(root, []);
    groupsByRoot.get(root).push(s.sessionId);
  }

  const groups = [];
  for (const members of groupsByRoot.values()) {
    if (members.length < 2) continue;
    members.sort();
    const days = new Set();
    for (const id of members) {
      const d = dayOf(byId.get(id).startedAt);
      if (d) days.add(d);
    }
    const qualified = members.length >= config.min_sessions && days.size >= config.min_days;
    groups.push({
      members,
      dayList: Array.from(days).sort(),
      qualified,
      medoidId: medoid(members, byId),
      project: byId.get(members[0]).project
    });
  }
  groups.sort((a, b) => (a.members[0] < b.members[0] ? -1 : 1));
  return groups;
}

// Medoid: the member with the highest summed similarity to the others.
// Lexicographic tie-break keeps it deterministic.
function medoid(members, byId) {
  let best = members[0];
  let bestScore = -1;
  for (const id of members) {
    const s = byId.get(id);
    let score = 0;
    for (const other of members) {
      if (other === id) continue;
      score += minhash.estJaccard(s.sig, byId.get(other).sig);
    }
    if (score > bestScore || (score === bestScore && id < best)) {
      best = id;
      bestScore = score;
    }
  }
  return best;
}

function fingerprintOf(medoidRow) {
  const s = parseSessionRow(medoidRow);
  const normText = s.prompts.map((p) => normalize.normalizePrompt(p)).join(' | ');
  const toolMultiset = s.seq.slice().sort().join(',');
  return crypto.createHash('sha256').update(normText + '|' + toolMultiset).digest('hex').slice(0, 12);
}

// Reconcile computed groups with persisted cluster rows.
function reconcile(database, groups, config) {
  const existing = db.allClusters(database);
  const membersByCluster = new Map();
  for (const c of existing) {
    membersByCluster.set(c.cluster_id, new Set(db.memberSessionIds(database, c.cluster_id)));
  }

  const now = new Date().toISOString();

  for (const group of groups) {
    // Find overlapping existing rows
    const overlapping = existing.filter((c) => {
      const mem = membersByCluster.get(c.cluster_id);
      return group.members.some((id) => mem.has(id));
    });

    let target = null;
    if (overlapping.length > 0) {
      // Highest status priority wins; then most overlap; then oldest row.
      overlapping.sort((a, b) => {
        const pa = STATUS_PRIORITY[a.status] || 0;
        const pb = STATUS_PRIORITY[b.status] || 0;
        if (pa !== pb) return pb - pa;
        const oa = group.members.filter((id) => membersByCluster.get(a.cluster_id).has(id)).length;
        const ob = group.members.filter((id) => membersByCluster.get(b.cluster_id).has(id)).length;
        if (oa !== ob) return ob - oa;
        return a.cluster_id - b.cluster_id;
      });
      target = overlapping[0];
      // Absorb lower-priority forming/candidate duplicates from merges.
      for (const extra of overlapping.slice(1)) {
        if (extra.status === 'forming' || extra.status === 'candidate') {
          database.prepare('DELETE FROM cluster_members WHERE cluster_id = ?').run(extra.cluster_id);
          database.prepare('DELETE FROM clusters WHERE cluster_id = ?').run(extra.cluster_id);
          membersByCluster.set(extra.cluster_id, new Set());
        }
      }
    }

    const medoidRow = db.getSession(database, group.medoidId);
    const title = firstPromptStem(medoidRow);

    if (!target) {
      const status = group.qualified ? 'candidate' : 'forming';
      const fp = fingerprintOf(medoidRow);
      // Fingerprint collision with an unrelated persisted row is
      // possible in principle; suffix deterministically if taken.
      let finalFp = fp;
      let n = 2;
      while (db.getClusterByFingerprint(database, finalFp)) {
        finalFp = fp.slice(0, 10) + String(n).padStart(2, '0');
        n++;
      }
      database.prepare(`
        INSERT INTO clusters (fingerprint, status, first_day, last_day, session_count,
          project, title_hint, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(finalFp, status, group.dayList[0] || null,
        group.dayList[group.dayList.length - 1] || null,
        group.members.length, group.project, title, now);
      const row = db.getClusterByFingerprint(database, finalFp);
      replaceMembers(database, row.cluster_id, group.members);
      continue;
    }

    // Update the surviving row.
    let status = target.status;
    let fingerprint = target.fingerprint;
    if (status === 'forming') {
      // Not yet frozen: fingerprint may follow the current medoid.
      const fresh = fingerprintOf(medoidRow);
      const clash = db.getClusterByFingerprint(database, fresh);
      if (!clash || clash.cluster_id === target.cluster_id) fingerprint = fresh;
      if (group.qualified) status = 'candidate';
    } else if (status === 'dismissed') {
      // Tombstone: revive only if membership doubled since dismissal.
      const base = target.dismissed_count || 0;
      if (base > 0 && group.members.length >= base * 2) status = 'candidate';
    }
    database.prepare(`
      UPDATE clusters SET fingerprint = ?, status = ?, first_day = ?, last_day = ?,
        session_count = ?, project = ?, title_hint = ?, updated_at = ?
      WHERE cluster_id = ?
    `).run(fingerprint, status, group.dayList[0] || null,
      group.dayList[group.dayList.length - 1] || null,
      group.members.length, group.project, title, now, target.cluster_id);
    replaceMembers(database, target.cluster_id, group.members);
    // Taken: when a cluster splits, the next group gets a row of its own.
    membersByCluster.set(target.cluster_id, new Set(group.members));
  }
}

function replaceMembers(database, clusterId, members) {
  database.prepare('DELETE FROM cluster_members WHERE cluster_id = ?').run(clusterId);
  const ins = database.prepare('INSERT OR IGNORE INTO cluster_members (cluster_id, session_id) VALUES (?, ?)');
  for (const id of members) ins.run(clusterId, id);
}

function firstPromptStem(sessionRow) {
  if (!sessionRow) return null;
  try {
    const prompts = JSON.parse(sessionRow.prompts_json || '[]');
    if (prompts.length === 0) return null;
    return String(prompts[0]).replace(/\s+/g, ' ').trim().slice(0, 80);
  } catch (_) {
    return null;
  }
}

// One call: recompute groups from the index and reconcile persistence.
// Sessions indexed before their project was excluded take no part.
function recluster(database, config) {
  const hidden = indexer.ignoredSessionIds(database, config);
  const rows = db.clusterableSessions(database).filter((row) => !hidden.has(row.session_id));
  const groups = computeGroups(rows, config);
  // In one step, or a status that the user sets meanwhile could be lost.
  db.transaction(database, () => reconcile(database, groups, config));
  return groups;
}

module.exports = { computeGroups, reconcile, recluster, fingerprintOf, medoid };
