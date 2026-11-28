const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { parseBucketPath, storageError, encodeKey } = require('../lib/storage-client');
const { resolveCopy, uploadKey, downloadPath, linkSeconds } = require('../commands/files');
const { AfError } = require('../lib/errors');

const cli = path.resolve(__dirname, '../bin/af-cli.js');

test('parseBucketPath splits bucket and key and rejects bad names', () => {
  assert.deepEqual(parseBucketPath('avatars/photos/cat.png'), { bucket: 'avatars', key: 'photos/cat.png' });
  assert.deepEqual(parseBucketPath('af://avatars/'), { bucket: 'avatars', key: '' });
  assert.deepEqual(parseBucketPath('avatars'), { bucket: 'avatars', key: '' });
  assert.throws(() => parseBucketPath('Bad_Bucket/x'), (error) => error.code === 'validation_failed');
  assert.equal(encodeKey('photos/cat 1.png'), 'photos/cat%201.png');
});

test('cp direction: existing local source uploads, otherwise downloads', () => {
  const exists = (p) => p === './cat.png';
  assert.equal(resolveCopy('./cat.png', 'avatars/cat.png', exists).direction, 'upload');
  assert.equal(resolveCopy('avatars/cat.png', '.', exists).direction, 'download');
  assert.equal(resolveCopy('missing.png', 'af://avatars/x', exists).direction, 'upload');
  assert.throws(() => resolveCopy('af://a1b/x', 'af://a1b/y', exists));
  assert.equal(uploadKey('', '/tmp/cat.png'), 'cat.png');
  assert.equal(uploadKey('photos/', '/tmp/cat.png'), 'photos/cat.png');
  assert.equal(uploadKey('photos/dog.png', '/tmp/cat.png'), 'photos/dog.png');
  assert.equal(downloadPath(os.tmpdir(), 'photos/cat.png'), path.join(os.tmpdir(), 'cat.png'));
  assert.equal(linkSeconds('1h'), 3600);
  assert.equal(linkSeconds('1d'), 86400);
  assert.equal(linkSeconds('7d'), 604800);
  assert.throws(() => linkSeconds('8d'));
  assert.throws(() => linkSeconds('200h'));
});

test('storage error codes map to CLI codes and exit codes', () => {
  const mapped = storageError(new AfError('gone', { code: 'bucket_not_found' }));
  assert.equal(mapped.code, 'not_found');
  assert.equal(mapped.exitCode, 3);
  assert.equal(mapped.details.storage_code, 'bucket_not_found');
  assert.equal(storageError(new AfError('taken', { code: 'bucket_name_taken' })).exitCode, 5);
  assert.equal(storageError(new AfError('full', { code: 'storage_quota_exceeded' })).exitCode, 6);
});

function fakeServer() {
  const requests = [];
  const bucket = {
    id: 1, name: 'avatars', visibility: 'public', status: 'active', bytes_used: 2048, object_count: 2,
    public_base_url: 'http://alice.files.test/avatars', s3: { endpoint: 'http://unused.test', bucket: 'avatars', region: 'auto' },
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const body = Buffer.concat(chunks);
      requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body });
      const json = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      const route = `${req.method} ${url.pathname}`;
      if (route === 'POST /api/buckets') return json(201, { ...bucket, ...JSON.parse(body) });
      if (route === 'GET /api/buckets') return json(200, { buckets: [bucket] });
      if (route === 'GET /api/buckets/avatars') return json(200, bucket);
      if (route === 'GET /api/buckets/missing') return json(404, { error: 'Bucket not found', code: 'bucket_not_found' });
      if (route === 'POST /api/buckets/avatars/links') {
        return json(200, { url: 'http://alice.files.test/avatars/cat.png?af_exp=1&af_sig=s', expires_at: '2026-12-01T00:00:00Z' });
      }
      if (route === 'POST /api/buckets/avatars/attachments') {
        const parsed = JSON.parse(body);
        if (parsed.attachable_type === 'deployment') return json(404, { error: 'not found', code: 'attachable_not_found' });
        return json(201, { id: 5, attachable_type: 'function', redeploy: 'skipped' });
      }
      if (route === 'POST /api/storage_keys') return json(201, { id: 7, access_key_id: 'AFKX', secret_access_key: 'shh', ...JSON.parse(body) });
      if (route === 'GET /v1/b/avatars') return json(200, { files: [{ key: 'photos/a.png', size: 10 }], folders: ['photos/x/'], next_cursor: null });
      if (route === 'DELETE /v1/b/avatars' && url.searchParams.get('prefix')) return json(200, { deleted: 2 });
      if (route === 'PUT /v1/b/avatars/photos/cat%201.png') {
        return json(200, { key: 'photos/cat 1.png', size: body.length, etag: '"e"', url: 'http://alice.files.test/avatars/photos/cat%201.png' });
      }
      if (route === 'GET /v1/b/avatars/photos/a.png') {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': '5' });
        return res.end('hello');
      }
      if (route === 'DELETE /v1/b/avatars/photos/a.png') { res.writeHead(204); return res.end(); }
      return json(404, { error: 'no route', code: 'not_found' });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, requests, url: `http://127.0.0.1:${server.address().port}` })));
}

function run(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args, '-o', 'json'], { env: { ...process.env, ...env } });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr, json: stdout ? JSON.parse(stdout) : null }));
  });
}

test('storage commands against a fake Rails + storage server', async (t) => {
  const fake = await fakeServer();
  t.after(() => fake.server.close());
  const env = { AF_API_URL: fake.url, AF_STORAGE_URL: fake.url, AF_TOKEN: 'af_test' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-storage-'));

  const created = await run(['bucket', 'create', 'avatars', '--public'], env);
  assert.equal(created.code, 0, created.stderr);
  assert.deepEqual(JSON.parse(fake.requests.at(-1).body), { name: 'avatars', visibility: 'public' });

  const listed = await run(['bucket', 'ls'], env);
  assert.equal(listed.json.items[0].name, 'avatars');

  const files = await run(['ls', 'avatars/photos/'], env);
  assert.equal(files.code, 0, files.stderr);
  assert.equal(fake.requests.at(-1).query.prefix, 'photos/');
  assert.equal(files.json.files[0].key, 'photos/a.png');

  const local = path.join(dir, 'cat 1.png');
  fs.writeFileSync(local, Buffer.alloc(4096, 7));
  const uploaded = await run(['cp', local, 'avatars/photos/'], env);
  assert.equal(uploaded.code, 0, uploaded.stderr);
  const put = fake.requests.at(-1);
  assert.equal(put.headers['content-length'], '4096');
  assert.equal(put.headers.authorization, 'Bearer af_test');
  assert.equal(put.body.length, 4096);
  assert.equal(uploaded.json.uploaded.key, 'photos/cat 1.png');

  const downloaded = await run(['cp', 'avatars/photos/a.png', `${dir}/`], env);
  assert.equal(downloaded.code, 0, downloaded.stderr);
  assert.equal(fs.readFileSync(path.join(dir, 'a.png'), 'utf8'), 'hello');
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('af-partial')), []);

  const removed = await run(['rm', 'avatars/photos/a.png'], env);
  assert.equal(removed.json.deleted, true);

  const refused = await run(['rm', '-r', 'avatars/photos'], env);
  assert.equal(refused.code, 130);
  const folder = await run(['rm', '-r', 'avatars/photos', '--yes'], env);
  assert.equal(folder.json.deleted, 2);
  assert.equal(fake.requests.at(-1).query.prefix, 'photos/');

  const shared = await run(['share', 'avatars/cat.png', '--expires', '15m'], env);
  assert.deepEqual(JSON.parse(fake.requests.at(-1).body), { key: 'cat.png', method: 'GET', expires_in: 900, download: false });
  assert.match(shared.json.url, /af_sig=/);

  const attached = await run(['bucket', 'attach', 'avatars', '--to', 'my-fn'], env);
  assert.equal(attached.code, 0, attached.stderr);
  assert.equal(JSON.parse(fake.requests.at(-1).body).attachable_type, 'function');

  const key = await run(['bucket', 'keys', 'create', 'laptop', '--bucket', 'avatars', '--read-only'], env);
  assert.deepEqual(JSON.parse(fake.requests.at(-1).body), { name: 'laptop', permission: 'read', scope: 'selected', buckets: ['avatars'] });
  assert.equal(key.json.storage_key.secret_access_key, 'shh');

  const missing = await run(['ls', 'missing/'], { ...env, AF_STORAGE_URL: '' });
  assert.equal(missing.code, 3);
  assert.equal(missing.json.error.code, 'not_found');
  assert.equal(missing.json.error.details.storage_code, 'bucket_not_found');
});
