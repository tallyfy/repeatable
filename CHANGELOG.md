# Changelog

All notable changes to this plugin are documented here. The format follows
Keep a Changelog; versions follow SemVer. Users receive plugin updates only
when the `version` field in `.claude-plugin/plugin.json` changes.

## [Unreleased]

- `/repeatable:setup` and the other commands now use the same data folder as
  the background worker. Before, they kept a config and an index of their
  own in `~/.claude/plugins/data/repeatable`, so a project that you excluded
  in setup was still indexed after each session. If the worker's folder has
  no `config.json`, the one from there is copied. The old index is not
  merged, so a process that you dismissed or pushed can show up as new, and
  earlier drafts don't show. If you indexed your history in setup, run the
  deep scan again. `PRIVACY.md` says what is in the old folder.
- A `config.json` that can't be read no longer counts as empty. Before, a
  trailing comma was enough to index the projects in `ignore_projects`, and
  the next change to a setting wrote the empty list over the file. Now the
  plugin stops indexing until you correct the file, and finished sessions
  wait in the queue. `/repeatable:status` and the worker's log say what is
  wrong, and `config-set` leaves the file alone.
- `ignore_projects` covers a folder and everything under it, and no folder
  beside it. A slash at the end and `~` for the home folder now work, and on
  Windows so do forward slashes and any letter case. If you relied on
  `/work/app` to cover `/work/app2` as well, add `/work/app2` to the list.
- If you exclude a project that was already indexed, its clusters, prompts
  and drafts no longer show. The rows stay in the local database.
  `PRIVACY.md` names two limits.
- A session that moved between folders is left out if any of them is
  excluded. Before, only its last folder counted, and in a deep scan only
  its first. Such a session now always belongs to the project it started in.
- A deep scan reads the sessions that an older version indexed once more, to
  store all their folders. It no longer reads excluded sessions again each
  time, so `deep_remaining` gets to zero.
- `cli.js run` returns an error when another worker is at work or the run
  failed. Before, it said `ok` although nothing was indexed.
- When a cluster splits, for example because you excluded a project, each
  part now gets its own row. Before, the parts could overwrite each other.
  A dismissal that you make while the worker runs is no longer lost.
- `PRIVACY.md` now names `/repeatable:status` and `/repeatable:setup` among
  the commands that show indexed text in your Claude Code session.

- The plugin carries the Tallyfy icon (`.claude-plugin/icon.png`), which the Claude
  directory uses as the listing icon.

- The background worker and the commands the skills run now wait briefly
  when another process is using the local index, instead of failing with
  "database is locked". Before, a worker that started while a skill such as
  `/repeatable:status` had the index open could log that error and index
  nothing until its next run.

## [0.1.3] - 2026-09-29

- Repeatable no longer bundles its own Tallyfy MCP server. It uses the
  Tallyfy connection you already have (the Tallyfy plugin, the Tallyfy
  connector, or a server added with `claude mcp add`), so installing it next
  to the Tallyfy plugin no longer adds a second copy of the Tallyfy tools.
  If you relied on the bundled server, run `/repeatable:setup` to connect
  Tallyfy again. Detection and review work without it; only the push step
  needs Tallyfy.

## [0.1.2] - 2026-09-28

Clears what Anthropic's Claude directory portal reported on 0.1.1.

- The background worker now starts with only the environment variables it
  reads, instead of a copy of the whole environment.
- `worker/cluster.js` writes its key separator as an escape, so the file is
  plain text rather than reading as binary.
- The redaction test builds its fake secrets from pieces, so the shipped
  file holds no credential-shaped literal.
- `plugin.json` names the privacy policy.

## [0.1.1] - 2026-09-28

- The bundled Tallyfy MCP server now uses `https://mcp.tallyfy.com/`, the
  same URL as Tallyfy's connector in the Claude directory, so people who
  have both see one set of tools. The old `/mcp` path still works.

## [0.1.0] - 2026-07-23

Initial public version.

- SessionEnd capture hook: queues finished sessions and exits immediately;
  a detached worker does all parsing off the session path.
- Defensive JSONL transcript parser (allowlist extraction, fail-loud past
  20 percent unparseable lines).
- Local SQLite index via Node's built-in node:sqlite (zero npm
  dependencies).
- Zero-LLM detection: MinHash over normalized prompts plus tool-sequence
  similarity; a cluster is 3 or more similar sessions across 2 or more
  days (configurable).
- /repeatable:setup, /repeatable:review, /repeatable:import,
  /repeatable:status commands.
- Push to Tallyfy via the user's own Tallyfy MCP connection, with
  fingerprint-based dedupe (later detections propose an update, not a
  duplicate).
- Privacy gates: ingest and outbound redaction, storage allowlist,
  no-network test.
