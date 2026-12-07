const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const { collectFiles, hashFiles, createArchive, runPool } = require('../lib/static-site');
const { resolveStaticOptions, describeLimit, withLimitDetails } = require('../commands/deploy-static');
const { AfError } = require('../lib/errors');
const { EXIT_CODES } = require('../lib/exit-codes');

const cli = path.resolve(__dirname, '../bin/af-cli.js');
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
const LONG = `${'deep/'.repeat(25)}file-with-a-long-name.txt`;

function makeSite() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-site-test-'));
  const write = (rel, data) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), data);
  };
  write('index.html', '<h1>hi</h1>');
  write('assets/app.js', 'console.info(1)');
  write('assets/copy.js', 'console.info(1)'); // same content as app.js
  write('empty.txt', '');
  write('café.txt', 'unicode');
  write(LONG, 'long');
  write('.DS_Store', 'junk');
  write('.git/HEAD', 'ref');
  write('node_modules/x/index.js', 'x');
  fs.symlinkSync(path.join(dir, 'index.html'), path.join(dir, 'link.html'));
  return dir;
}

// Minimal tar reader for the archive test: { name: content } with pax paths applied.
function readTarGz(buffer) {
  const tar = zlib.gunzipSync(buffer);
  const entries = {};
  let offset = 0;
  let paxPath = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/s, '').trim(), 8);
    const type = String.fromCharCode(header[156]);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') { paxPath = /\d+ path=(.*)\n/.exec(body.toString('utf8'))[1]; continue; }
    entries[paxPath || name] = body.toString('utf8');
    paxPath = null;
  }
  return entries;
}

test('collectFiles skips .git, node_modules, .DS_Store and symlinks, and sorts paths', async () => {
  const dir = makeSite();
  const { files, skippedSymlinks, ignored } = await collectFiles(dir);
  assert.deepEqual(files.map((file) => file.path), ['assets/app.js', 'assets/copy.js', 'café.txt', LONG, 'empty.txt', 'index.html'].sort());
  assert.deepEqual(skippedSymlinks, ['link.html']);
  assert.equal(ignored, 3);
  await assert.rejects(collectFiles(path.join(dir, 'missing')), (error) => error.code === 'validation_failed');
});

test('worker pool hashing matches inline hashing', async () => {
  const dir = makeSite();
  const pooled = await hashFiles((await collectFiles(dir)).files, { workers: 3 });
  const inline = await hashFiles((await collectFiles(dir)).files, { workers: 0 });
  assert.deepEqual(pooled.map((f) => [f.path, f.sha256, f.size]), inline.map((f) => [f.path, f.sha256, f.size]));
  assert.equal(pooled.find((f) => f.path === 'index.html').sha256, sha('<h1>hi</h1>'));
  assert.equal(pooled.find((f) => f.path === 'empty.txt').size, 0);
});

test('createArchive writes a tar.gz with pax records for long and non-ASCII names', async () => {
  const dir = makeSite();
  const { files } = await collectFiles(dir);
  const archive = await createArchive(files);
  try {
    const entries = readTarGz(fs.readFileSync(archive.path));
    assert.equal(entries['index.html'], '<h1>hi</h1>');
    assert.equal(entries[LONG], 'long');
    assert.equal(entries['café.txt'], 'unicode');
    assert.equal(entries['empty.txt'], '');
    assert.equal(Object.keys(entries).length, files.length);
  } finally {
    await archive.cleanup();
  }
});

test('runPool caps concurrency', async () => {
  let active = 0; let peak = 0;
  await runPool([...Array(20).keys()], 8, async () => {
    active += 1; peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
  });
  assert.equal(peak, 8);
});

test('static options: --private, --no-activate, name from the parent deploy command', () => {
  const resolved = resolveStaticOptions({ private: true, activate: false }, { name: 'docs' });
  assert.equal(resolved.name, 'docs');
  assert.equal(resolved.visibility, 'private_access');
  assert.equal(resolved.activate, false);
  assert.throws(() => resolveStaticOptions({}, {}), /--name is required/);
  assert.throws(() => resolveStaticOptions({ name: 'a', group: 'g', groupId: '1' }), /at most one/);
});

// Fake API + storage on one port. Signed URLs use t.files.localhost so the
// CLI's loopback mapping for *.localhost is exercised as well.
function fakePlatform({ conflict = false, limitError = null } = {}) {
  const state = { blobs: new Map(), archive: null, deployBody: null, linkCalls: [], finalizeCalls: 0, polls: 0, putFailures: 0, activated: null };
  let port;
  const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  const deployment = { slug: 'docs-1', name: 'docs', kind: 'static_site', status: 'provisioned', visibility: 'public_access', url: 'http://docs-dp-t.localhost:8000' };
  const signed = (key) => `http://t.files.localhost:${port}/af-sites/${key}?af_sig=x`;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://x');
      if (req.method === 'PUT' && url.pathname.startsWith('/af-sites/b/')) {
        const key = url.pathname.slice('/af-sites/b/'.length);
        if (req.headers.authorization) return json(res, 400, { error: 'credentials sent to storage' });
        if (key === state.flakySha && state.putFailures === 0) { state.putFailures += 1; return json(res, 503, {}); }
        if (sha(body) !== key) return json(res, 400, { error: 'XAmzContentSHA256Mismatch' });
        state.blobs.set(key, body);
        return json(res, 200, {});
      }
      if (req.method === 'PUT' && url.pathname === '/af-sites/u/archive.tar.gz') { state.archive = body; return json(res, 200, {}); }
      if (url.pathname === '/api/deployments/docs-1' || url.pathname === '/api/deployments/docs') {
        return json(res, 200, { data: { id: '5', type: 'deployment', attributes: deployment } });
      }
      if (req.method === 'POST' && url.pathname === '/api/static_sites/deploy') {
        const payload = JSON.parse(body);
        state.deployBody = payload;
        if (limitError) return json(res, 413, limitError);
        if (conflict) return json(res, 409, { error: 'Version 3 of this site is still uploading.', code: 'version_in_progress', details: { sequence: 3 } });
        const base = { deployment: { ...deployment, created: true }, version: { sequence: 4, status: 'uploading' }, warnings: ['No index.html at the root'] };
        if (payload.source === 'archive') return json(res, 201, { ...base, upload: null, archive_url: signed('u/archive.tar.gz') });
        const unique = [...new Set(payload.files.map((file) => file.sha256))];
        state.missing = unique.filter((s) => s !== sha('<h1>hi</h1>')); // index.html already stored
        state.flakySha = state.missing[0];
        return json(res, 201, { ...base, archive_url: null, upload: {
          missing_count: state.missing.length, links: [{ sha256: state.missing[0], url: signed(`b/${state.missing[0]}`) }], links_next: true,
        } });
      }
      if (req.method === 'POST' && url.pathname === '/api/deployments/docs-1/static_versions/4/links') {
        const { sha256s } = JSON.parse(body);
        state.linkCalls.push(sha256s);
        const links = sha256s.filter((s) => state.missing.includes(s)).map((s) => ({ sha256: s, url: signed(`b/${s}`) }));
        return json(res, 200, { missing_count: state.missing.length, links, links_next: false });
      }
      if (req.method === 'POST' && url.pathname === '/api/deployments/docs-1/static_versions/4/finalize') {
        state.finalizeCalls += 1;
        const missing = (state.missing || []).filter((s) => !state.blobs.has(s));
        if (missing.length) return json(res, 409, { error: 'missing', code: 'upload_incomplete', details: { missing } });
        return json(res, 202, { version: { sequence: 4, status: 'processing', live: false }, live: false, noop: false, url: null, deployment });
      }
      if (req.method === 'GET' && url.pathname === '/api/deployments/docs-1/static_versions/4') {
        state.polls += 1;
        const ready = state.polls > 1;
        return json(res, 200, { version: { sequence: 4, status: ready ? 'ready' : 'processing', live: ready }, url: deployment.url, deployment });
      }
      if (req.method === 'GET' && url.pathname === '/api/deployments/docs-1/static_versions') {
        return json(res, 200, { deployment, live_sequence: 4, versions: [{ sequence: 4, status: 'ready', live: true }, { sequence: 3, status: 'ready', live: false }], has_more: false, next_cursor: null });
      }
      if (req.method === 'POST' && url.pathname === '/api/deployments/docs-1/static_versions/3/activate') {
        state.activated = 3;
        return json(res, 200, { version: { sequence: 3, status: 'ready', live: true }, previous_sequence: 4, live: true, url: deployment.url, deployment });
      }
      return json(res, 404, { error: 'not found', code: 'not_found' });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    port = server.address().port;
    resolve({ state, server, apiUrl: `http://127.0.0.1:${port}` });
  }));
}

function run(args, apiUrl) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, AF_API_URL: apiUrl, AF_TOKEN: 'test-token', AF_NO_UPDATE: '1' } });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('deploy static: manifest, paged links, retried PUT, 202 finalize then poll', async () => {
  const { state, server, apiUrl } = await fakePlatform();
  try {
    const dir = makeSite();
    const result = await run(['deploy', 'static', dir, '--name', 'docs', '--private', '-o', 'json'], apiUrl);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim().split('\n').length, 1);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.live, true);
    assert.equal(payload.url, 'http://docs-dp-t.localhost:8000');
    assert.equal(payload.mode, 'manifest');
    assert.equal(payload.files.total, 6);
    assert.equal(payload.files.reused, 1); // index.html
    assert.equal(payload.files.uploaded, 4); // app.js and copy.js share one blob
    assert.equal(state.deployBody.visibility, 'private_access');
    assert.equal(state.deployBody.source, 'upload');
    assert.equal(state.deployBody.activate, true);
    assert.ok(!state.deployBody.files.some((file) => /node_modules|\.git\/|DS_Store|link\.html/.test(file.path)));
    assert.equal(state.linkCalls.length, 1);
    assert.equal(state.blobs.size, 4);
    assert.equal(state.putFailures, 1);
    assert.equal(state.finalizeCalls, 1);
    assert.match(result.stderr, /Live at http:\/\/docs-dp-t\.localhost:8000/);
    assert.match(result.stderr, /4 uploaded .*1 reused/);
    assert.match(result.stderr, /Warning: No index.html/);
  } finally {
    server.close();
  }
});

test('deploy static --archive uploads one tar.gz and waits for processing', async () => {
  const { state, server, apiUrl } = await fakePlatform();
  try {
    const dir = makeSite();
    const result = await run(['deploy', '--name', 'docs', 'static', dir, '--archive', '--no-activate', '-o', 'json'], apiUrl);
    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.mode, 'archive');
    assert.equal(state.deployBody.source, 'archive');
    assert.equal(state.deployBody.activate, false);
    assert.equal(state.deployBody.archive.size, state.archive.length);
    assert.equal(readTarGz(state.archive)['index.html'], '<h1>hi</h1>');
  } finally {
    server.close();
  }
});

test('deploy static maps version_in_progress to a conflict exit code', async () => {
  const { server, apiUrl } = await fakePlatform({ conflict: true });
  try {
    const result = await run(['deploy', 'static', makeSite(), '--name', 'docs', '-o', 'json'], apiUrl);
    assert.equal(result.code, 5);
    const { error } = JSON.parse(result.stdout);
    assert.equal(error.code, 'version_in_progress');
    assert.equal(error.details.sequence, 3);
    assert.match(error.next[0].command, /--replace/);
  } finally {
    server.close();
  }
});

test('describeLimit reads the shared {limit, actual, unit} details of both 413s', () => {
  assert.equal(describeLimit({ limit: 5 * 1024 * 1024, actual: 6 * 1024 * 1024, unit: 'bytes' }), '6.0 MB, limit 5.0 MB');
  assert.equal(describeLimit({ limit: 1000, actual: 1500, unit: 'files' }), '1,500 files, limit 1,000 files');
  assert.equal(describeLimit({ limit: 1000, unit: 'files' }), 'limit 1,000 files');
  assert.equal(describeLimit({ limit_bytes: 5242880 }), null);
  assert.equal(describeLimit(undefined), null);

  const error = new AfError('Too many files.', { code: 'static_site_file_limit', details: { limit: 10, actual: 11, unit: 'files' } });
  assert.equal(withLimitDetails(error).message, 'Too many files. (11 files, limit 10 files)');
  assert.equal(withLimitDetails(error).message, 'Too many files. (11 files, limit 10 files)'); // not appended twice
  const other = new AfError('nope', { code: 'not_found', details: { limit: 1, unit: 'files' } });
  assert.equal(withLimitDetails(other).message, 'nope');
});

test('deploy static reports a 413 with its limit details and the quota exit code', async () => {
  const details = { limit: 5 * 1024 * 1024, actual: 7 * 1024 * 1024, unit: 'bytes' };
  const { server, apiUrl } = await fakePlatform({
    limitError: { error: 'The archive is larger than the 5 MB per version limit', code: 'static_site_size_limit', details },
  });
  try {
    const result = await run(['deploy', 'static', makeSite(), '--name', 'docs', '--archive', '-o', 'json'], apiUrl);
    assert.equal(result.code, EXIT_CODES.quota);
    const { error } = JSON.parse(result.stdout);
    assert.equal(error.code, 'static_site_size_limit');
    assert.deepEqual(error.details, details);
    assert.match(error.message, /\(7\.0 MB, limit 5\.0 MB\)$/);
  } finally {
    server.close();
  }
});

test('releases and rollback use static versions when kind is static_site', async () => {
  const { state, server, apiUrl } = await fakePlatform();
  try {
    const list = await run(['releases', 'docs-1', '-o', 'json'], apiUrl);
    assert.equal(list.code, 0, list.stderr);
    assert.deepEqual(JSON.parse(list.stdout).versions.map((v) => v.sequence), [4, 3]);
    const rollback = await run(['rollback', 'docs-1', '3', '--yes', '-o', 'json'], apiUrl);
    assert.equal(rollback.code, 0, rollback.stderr);
    const payload = JSON.parse(rollback.stdout);
    assert.equal(payload.kind, 'static_site');
    assert.equal(payload.previous_sequence, 4);
    assert.equal(state.activated, 3);
  } finally {
    server.close();
  }
});
