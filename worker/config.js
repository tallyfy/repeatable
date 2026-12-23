'use strict';

// User configuration: defaults merged with config.json in the data dir.
// Owned by /repeatable:setup, hand-editable, versioned by config_version.

const fs = require('fs');
const path = require('path');
const paths = require('./paths');

const DEFAULTS = {
  config_version: 1,
  min_sessions: 3,
  min_days: 2,
  similarity: {
    prompt_jaccard: 0.5,
    tool_sequence: 0.6
  },
  ignore_projects: [],
  cross_project: false,
  trivial: {
    min_prompts: 1,
    min_duration_seconds: 60
  },
  tallyfy: {
    folder: null,
    tags: ['repeatable']
  }
};

function deepMerge(base, extra) {
  if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) {
    return extra === undefined ? base : extra;
  }
  const out = Object.assign({}, base);
  for (const k of Object.keys(extra)) {
    if (base && typeof base[k] === 'object' && !Array.isArray(base[k]) && base[k] !== null) {
      out[k] = deepMerge(base[k], extra[k]);
    } else {
      out[k] = extra[k];
    }
  }
  return out;
}

// What is wrong with the parsed content of config.json, or null.
function problemIn(user) {
  if (user === null || typeof user !== 'object' || Array.isArray(user)) {
    return 'it does not hold a JSON object';
  }
  const list = user.ignore_projects;
  if (list !== undefined && !(Array.isArray(list) && list.every((p) => typeof p === 'string'))) {
    return 'ignore_projects is not a list of folder paths in quotes';
  }
  return null;
}

// lstat sees a link whose target is gone, which counts as there.
function isThere(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

// The skills of version 0.1.3 and older wrote config.json to the fallback
// folder, where the background worker never looked. If there is no other
// config.json, copy that one, so that the projects excluded there count.
function adoptOldConfig(file) {
  const old = path.join(paths.fallbackDataDir(), path.basename(file));
  if (isThere(file) || !isThere(old)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(old, file, fs.constants.COPYFILE_EXCL);
}

// No config.json means the defaults. One that is there but can't be read
// throws: the list of projects the user excluded is in it, so going on
// without it would index what they asked to leave out.
function load() {
  const file = paths.configPath();
  let user = {};
  let problem = null;
  try {
    adoptOldConfig(file);
    if (isThere(file)) {
      user = JSON.parse(fs.readFileSync(file, 'utf8'));
      problem = problemIn(user);
    }
  } catch (err) {
    problem = err.message;
  }
  if (problem) {
    const err = new Error('The settings file ' + file + ' cannot be read: ' + problem +
      '. Nothing is indexed until you correct it, because the projects you excluded are listed there.');
    err.code = 'REPEATABLE_BAD_CONFIG';
    throw err;
  }
  return deepMerge(DEFAULTS, user);
}

function save(config) {
  const p = paths.configPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(config, null, 2) + '\n');
}

// Set a dot-path key, parsing the value as JSON when possible. Throws, and
// writes nothing, when config.json can't be read or could not be read after.
function set(dotPath, rawValue) {
  const config = load();
  let value;
  try {
    value = JSON.parse(rawValue);
  } catch (_) {
    value = rawValue;
  }
  const parts = dotPath.split('.');
  let node = config;
  for (let i = 0; i < parts.length - 1; i++) {
    if (typeof node[parts[i]] !== 'object' || node[parts[i]] === null) node[parts[i]] = {};
    node = node[parts[i]];
  }
  node[parts[parts.length - 1]] = value;
  const problem = problemIn(config);
  if (problem) throw new Error('Not saved: ' + problem + '.');
  save(config);
  return config;
}

module.exports = { DEFAULTS, load, save, set, deepMerge };
