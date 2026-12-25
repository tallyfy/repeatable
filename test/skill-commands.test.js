'use strict';

// Claude Code gives the plugin's data folder to hooks in the environment,
// but not to the commands a skill runs. So each command in a skill has to
// name it, or /repeatable:setup writes a config that the worker never reads
// (#27).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SKILLS = path.join(__dirname, '..', 'skills');

function commandLines(text) {
  return text.split('\n').filter((line) => /^\s*node .*cli\.js/.test(line));
}

function namesDataDir(line) {
  return line.endsWith(' --data-dir "${CLAUDE_PLUGIN_DATA}"');
}

test('every command in a skill names the data folder of the plugin', () => {
  let checked = 0;
  for (const file of fs.readdirSync(SKILLS, { recursive: true }).filter((f) => f.endsWith('.md'))) {
    for (const line of commandLines(fs.readFileSync(path.join(SKILLS, file), 'utf8'))) {
      assert.ok(namesDataDir(line.trimEnd()), file + ': ' + line);
      checked++;
    }
  }
  assert.ok(checked >= 10, 'found only ' + checked + ' commands');
});

test('the check sees a command without the data folder', () => {
  const [line] = commandLines('  node --no-warnings "${CLAUDE_PLUGIN_ROOT}/worker/cli.js" status');
  assert.strictEqual(namesDataDir(line), false);
});
