'use strict';

// config.json holds the list of projects the user excluded, so a file that
// is there but can't be read must never count as "no settings" (#27).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const configMod = require('../worker/config');

// Runs fn with a fresh data directory, and gives it the path of config.json
// and of the one that an older version would have written.
function withDataDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpt-config-'));
  process.env.REPEATABLE_DATA_DIR = dir;
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude');
  try {
    fn(path.join(dir, 'config.json'),
      path.join(dir, 'claude', 'plugins', 'data', 'repeatable', 'config.json'));
  } finally {
    delete process.env.REPEATABLE_DATA_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const BAD_CONFIG = { code: 'REPEATABLE_BAD_CONFIG' };

const UNREADABLE = {
  'a trailing comma': '{"ignore_projects": ["/work/private",]}',
  'an empty file': '',
  'null': 'null',
  'a list': '["/work/private"]',
  'a string': '"/work/private"',
  'ignore_projects as a string': '{"ignore_projects": "/work/private"}',
  'ignore_projects as null': '{"ignore_projects": null}',
  'ignore_projects with a number in it': '{"ignore_projects": ["/work/private", 7]}'
};

test('a missing config.json means the defaults', () => {
  withDataDir(() => assert.deepStrictEqual(configMod.load(), configMod.DEFAULTS));
});

test('a readable config.json is merged over the defaults', () => {
  withDataDir((file) => {
    fs.writeFileSync(file, '{"ignore_projects": ["/work/private"], "trivial": {"min_prompts": 2}}');
    const config = configMod.load();
    assert.deepStrictEqual(config.ignore_projects, ['/work/private']);
    assert.deepStrictEqual(config.trivial, { min_prompts: 2, min_duration_seconds: 60 });
    assert.strictEqual(config.min_sessions, 3);
  });
});

for (const [what, text] of Object.entries(UNREADABLE)) {
  test('config.json with ' + what + ' stops load() and is not overwritten by set()', () => {
    withDataDir((file) => {
      fs.writeFileSync(file, text);
      assert.throws(() => configMod.load(), (err) => {
        assert.strictEqual(err.code, BAD_CONFIG.code);
        assert.ok(err.message.includes(file), 'the message names the file: ' + err.message);
        return true;
      });
      assert.throws(() => configMod.set('min_sessions', '4'), BAD_CONFIG);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), text);
    });
  });
}

test('a config.json that cannot be opened stops load()', () => {
  withDataDir((file) => {
    fs.mkdirSync(file); // a folder of that name can't be read as a file
    assert.throws(() => configMod.load(), BAD_CONFIG);
  });
});

test('a config.json that links to a missing file stops load() and set()',
  { skip: process.platform === 'win32' ? 'links need extra rights on Windows' : false },
  () => {
    withDataDir((file) => {
      const target = file + '.elsewhere';
      fs.symlinkSync(target, file);
      assert.throws(() => configMod.load(), BAD_CONFIG);
      assert.throws(() => configMod.set('min_sessions', '4'), BAD_CONFIG);
      assert.strictEqual(fs.existsSync(target), false);
    });
  });

test('set() turns down a value that would make the file unreadable', () => {
  withDataDir((file) => {
    configMod.set('ignore_projects', '["/work/private"]');
    const before = fs.readFileSync(file, 'utf8');
    assert.throws(() => configMod.set('ignore_projects', '/work/other'), /ignore_projects/);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
    configMod.set('min_sessions', '4');
    const config = configMod.load();
    assert.deepStrictEqual(config.ignore_projects, ['/work/private']);
    assert.strictEqual(config.min_sessions, 4);
  });
});

test('without a config.json the one from the folder of an older version is copied', () => {
  withDataDir((file, oldFile) => {
    fs.mkdirSync(path.dirname(oldFile), { recursive: true });
    fs.writeFileSync(oldFile, '{"ignore_projects": ["/work/private"]}');
    assert.deepStrictEqual(configMod.load().ignore_projects, ['/work/private']);
    // From now on the new file counts, and the old one is left as it is.
    configMod.set('ignore_projects', '["/work/other"]');
    assert.deepStrictEqual(configMod.load().ignore_projects, ['/work/other']);
    assert.strictEqual(fs.readFileSync(oldFile, 'utf8'), '{"ignore_projects": ["/work/private"]}');
  });
});

test('an unreadable config.json of an older version stops load() too', () => {
  withDataDir((file, oldFile) => {
    fs.mkdirSync(path.dirname(oldFile), { recursive: true });
    fs.writeFileSync(oldFile, '{"ignore_projects": ["/work/private",]}');
    assert.throws(() => configMod.load(), BAD_CONFIG);
    assert.throws(() => configMod.load(), BAD_CONFIG);
  });
});
