import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('Windows setup enforces the Node.js minimum declared by package.json', async () => {
  const [packageText, setupScript] = await Promise.all([
    readFile(resolve(projectRoot, 'package.json'), 'utf8'),
    readFile(resolve(projectRoot, 'setup-ytdlp.bat'), 'utf8'),
  ]);

  const packageJson = JSON.parse(packageText);
  const engineMatch = /^>=\s*(\d+)$/.exec(packageJson.engines?.node ?? '');
  const setupMinimumMatch = /^set "NODE_MIN_MAJOR=(\d+)"$/im.exec(setupScript);

  assert.ok(engineMatch, 'package.json must declare a numeric minimum Node.js major version');
  assert.ok(setupMinimumMatch, 'setup-ytdlp.bat must define NODE_MIN_MAJOR');
  assert.equal(Number(setupMinimumMatch[1]), Number(engineMatch[1]));
  assert.match(setupScript, /where node\.exe/i, 'setup must detect whether Node.js is on PATH');
  assert.match(setupScript, /process\.versions\.node\.split\('\.'\)\[0\]/);
  assert.match(setupScript, /major >= minimum/);
  assert.match(setupScript, /Node\.js versi %NODE_MIN_MAJOR% atau lebih baru/i);
});
