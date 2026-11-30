const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { compareVersions, installMethod, autoUpdateEnabled } = require('../lib/updater');

const cli = path.resolve(__dirname, '../bin/af-cli.js');
const current = require('../package.json').version;

function run(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, ...env } });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function withRegistry(version, fn) {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ name: '@api-frenzy/cli', version }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}/latest`);
  } finally {
    server.close();
  }
}

test('compareVersions orders semver including prereleases', () => {
  assert.ok(compareVersions('1.2.0', '1.1.11') > 0);
  assert.ok(compareVersions('1.1.9', '1.1.10') < 0);
  assert.equal(compareVersions('v2.0.0', '2.0.0'), 0);
  assert.ok(compareVersions('2.0.0', '2.0.0-beta.1') > 0);
  assert.ok(compareVersions('2.0.0-alpha', '2.0.0-beta') < 0);
  assert.equal(compareVersions('garbage', '1.0.0'), 0);
});

test('installMethod only treats a real global node_modules install as updatable', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-update-'));
  const globalRoot = path.join(tmp, 'lib', 'node_modules', '@api-frenzy', 'cli');
  const npxRoot = path.join(tmp, '_npx', 'abc', 'node_modules', '@api-frenzy', 'cli');
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(npxRoot, { recursive: true });
  assert.equal(installMethod(globalRoot), 'npm-global');
  assert.equal(installMethod(npxRoot), 'npx');
  assert.equal(installMethod(path.resolve(__dirname, '..')), 'source');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('auto-update respects opt-outs', () => {
  assert.equal(autoUpdateEnabled({}, {}), true);
  assert.equal(autoUpdateEnabled({ autoUpdate: false }, {}), false);
  assert.equal(autoUpdateEnabled({}, { CI: 'true' }), false);
  assert.equal(autoUpdateEnabled({}, { AF_NO_UPDATE: '1' }), false);
});

test('update --check reports availability as one JSON document', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'af-home-'));
  await withRegistry('99.0.0', async (url) => {
    const result = await run(['update', '--check', '-o', 'json'], { AF_UPDATE_REGISTRY_URL: url, HOME: home });
    assert.equal(result.code, 0, result.stderr);
    const doc = JSON.parse(result.stdout);
    assert.equal(doc.current_version, current);
    assert.equal(doc.latest_version, '99.0.0');
    assert.equal(doc.update_available, true);
    assert.equal(doc.updated, false);
  });
  fs.rmSync(home, { recursive: true, force: true });
});

test('update from a source checkout refuses to install and points at npm', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'af-home-'));
  await withRegistry('99.0.0', async (url) => {
    const result = await run(['update', '-o', 'json'], { AF_UPDATE_REGISTRY_URL: url, HOME: home });
    assert.equal(result.code, 4);
    const doc = JSON.parse(result.stdout);
    assert.equal(doc.error.code, 'precondition_not_met');
    assert.match(doc.error.next[0].command, /npm install -g @api-frenzy\/cli@latest/);
  });
  fs.rmSync(home, { recursive: true, force: true });
});

test('update is a no-op when already on the latest version', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'af-home-'));
  await withRegistry(current, async (url) => {
    const result = await run(['update', '-o', 'json'], { AF_UPDATE_REGISTRY_URL: url, HOME: home });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).updated, false);
  });
  fs.rmSync(home, { recursive: true, force: true });
});
