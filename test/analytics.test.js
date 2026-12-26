const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { analyticsQuery } = require('../commands/analytics');

const cli = path.resolve(__dirname, '../bin/af-cli.js');
const MIB = 1_048_576;

const SERIES = {
  range: '24h', retention_days: 7, availability: 'available', has_resources: true,
  limits: { cpu_millicores: 500, memory_bytes: 512 * MIB }, resolution_seconds: 300,
  points: [{
    t: '2026-12-24T00:00:00Z', cpu_avg_millicores: 12.5, cpu_peak_millicores: 80, memory_avg_bytes: MIB, memory_peak_bytes: MIB,
    restarts: 0, hits: 1200, status: { '2xx': 1188, '3xx': 0, '4xx': 9, '5xx': 3 }, bytes: 1000, p50_ms: 20, p95_ms: 90,
  }],
  summary: {
    hits: 1200, errors: 12, server_errors: 3, bytes: 5 * MIB, p50_ms: 20, p95_ms: 90,
    cpu_avg_millicores: 12.5, cpu_peak_millicores: 80, memory_avg_bytes: 100 * MIB, memory_peak_bytes: 256 * MIB, restarts: 1,
  },
  visitors: [{ date: '2026-12-24', count: 7 }],
};
const PATHS = {
  range: '24h', retention_days: 7, availability: 'available',
  paths: [{ path: '/evil\u001b[2J', hits: 1200, errors: 12, bytes: 5 * MIB, p50_ms: 20, p95_ms: 90 }],
};

// A real local HTTP server, so URLs, queries and status codes are covered end to end.
async function serve(t, respond) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ url: req.url, body });
      const [status, payload] = respond(req.url);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const run = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { ...process.env, AF_API_URL: `http://127.0.0.1:${server.address().port}`, AF_TOKEN: 'x', AF_NO_UPDATE: '1' },
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  return { seen, run };
}

const healthy = (series = {}, paths = {}) => (url) =>
  [200, { success: true, data: url.includes('/analytics/paths') ? { ...PATHS, ...paths } : { ...SERIES, ...series } }];

test('analytics prints a readable summary', async (t) => {
  const { seen, run } = await serve(t, healthy());
  const { code, stdout, stderr } = await run(['analytics', 'web']);
  assert.equal(code, 0, stderr);
  assert.deepEqual(seen.map(({ url }) => url).sort(), [
    '/api/deployments/web/analytics/paths?range=24h', '/api/deployments/web/analytics?range=24h',
  ]);
  assert.match(stdout, /CPU +average 13m, peak 80m of 500m \(16\.0%\)/);
  assert.match(stdout, /Memory +average 100Mi, peak 256Mi of 512Mi \(50\.0%\)/);
  assert.match(stdout, /Hits +1,200/);
  assert.match(stdout, /Errors +12 \(1\.0%\), 3 from the server/);
  assert.match(stdout, /2026-12-24 +7/);
  assert.doesNotMatch(stdout, /requests|\u001b|[\u2013\u2014]/i);
});

test('--json emits one document with the full series', async (t) => {
  const { run } = await serve(t, healthy());
  for (const flags of [['--json'], ['-o', 'json']]) {
    const { code, stdout } = await run(['analytics', 'web', ...flags]);
    assert.equal(code, 0);
    assert.equal(stdout.trim().split('\n').length, 1);
    const body = JSON.parse(stdout);
    assert.equal(body.output_version, 1);
    assert.equal(body.points.length, 1);
    assert.equal(body.paths.length, 1);
    assert.equal(body.limits.cpu_millicores, 500);
  }
});

test('filters are sent, and --path skips the path list and resources', async (t) => {
  const { seen, run } = await serve(t, healthy());
  const { code, stdout } = await run(['analytics', 'web', '--range', '7d', '--path', '/users/:id', '--status', '5XX']);
  assert.equal(code, 0);
  assert.equal(seen.length, 1);
  const url = new URL(seen[0].url, 'http://x');
  assert.deepEqual(Object.fromEntries(url.searchParams), { range: '7d', path: '/users/:id', status_group: '5xx' });
  assert.match(stdout, /Not shown with --path/);
  assert.match(stdout, /whole app, not filtered/);
  assert.doesNotMatch(stdout, /Top paths/);
});

test('static sites and brand new apps have clear wording', async (t) => {
  const site = await serve(t, healthy({ has_resources: false, limits: null }));
  assert.match((await site.run(['analytics', 'docs'])).stdout, /static site has no running container/);

  const fresh = await serve(t, healthy({ points: [], summary: null, visitors: [] }, { paths: [] }));
  const { code, stdout } = await fresh.run(['analytics', 'web']);
  assert.equal(code, 0);
  assert.match(stdout, /CPU +no data yet \(limit 500m\)/);
  assert.match(stdout, /p50 -, p95 -/);
  assert.match(stdout, /No visitors yet/);
  assert.match(stdout, /No hits yet/);
});

test('unavailable analytics exits 1, and a failed path list alone does not', async (t) => {
  const down = await serve(t, healthy({ availability: 'unavailable', points: [], summary: null }, { availability: 'unavailable', paths: [] }));
  const failed = await down.run(['analytics', 'web', '--json']);
  assert.equal(failed.code, 1);
  const { error } = JSON.parse(failed.stdout);
  assert.equal(error.code, 'upstream_unavailable');
  assert.equal(error.retryable, true);
  assert.match(error.message, /Your app is not affected/);

  const partial = await serve(t, healthy({}, { availability: 'unavailable', paths: [] }));
  const { code, stdout, stderr } = await partial.run(['analytics', 'web', '--json']);
  assert.equal(code, 0);
  assert.equal(JSON.parse(stdout).paths, null);
  assert.match(stderr, /Top paths could not be read/);
});

test('plan range, not found and auth errors map to their exit codes', async (t) => {
  for (const [status, code, exit] of [[403, 'analytics_range_not_allowed', 6], [404, 'not_found', 3], [401, 'unauthorized', 2]]) {
    const { run } = await serve(t, () => [status, { error: 'nope', code, details: { retention_days: 7 } }]);
    const result = await run(['analytics', 'web', '--range', '30d', '--json']);
    assert.equal(result.code, exit, code);
    const { error } = JSON.parse(result.stdout);
    assert.equal(error.code, code);
    if (exit === 6) {
      assert.match(error.message, /keeps 7 days/);
      assert.equal(error.next[0].command, 'af-cli analytics web --range 7d');
    }
  }
});

test('invalid filters fail before network access', () => {
  const base = { range: '24h' };
  for (const [bad, message] of [
    [{ range: '2h' }, /--range/], [{ status: '1xx' }, /--status/], [{ path: '' }, /empty/],
    [{ path: '/a?b=1' }, /query string/], [{ path: `/${'a'.repeat(200)}` }, /at most 200/],
  ]) {
    assert.throws(() => analyticsQuery({ ...base, ...bad }), (error) => error.exitCode === 4 && message.test(error.message));
  }
});

test('old resource flags are accepted, ignored, hidden from help and never echoed', async (t) => {
  const { seen, run } = await serve(t, () => [201, { data: { id: '1', attributes: {
    status: 'pending', execution_args: { cpu_request: '100m', memory_request: '256Mi', cpu_limit: '500m', env_vars: { cpu_request: 'mine' } },
  } } }]);
  const flags = ['--name', 'web', '--cpu-request', '100m', '--memory-request', '256Mi', '--cpu-limit', '500m', '--memory-limit', '512Mi', '--json'];
  for (const source of [['--image', 'nginx'], ['--repo', 'o/r', '--installation-id', '1']]) {
    const { code, stdout, stderr } = await run(['deploy', ...source, ...flags]);
    assert.equal(code, 0, stderr);
    assert.doesNotMatch(seen.at(-1).body, /cpu_request|memory_request/);
    assert.match(seen.at(-1).body, /"cpu_limit":"500m".*"memory_limit":"512Mi"/);
    assert.deepEqual(JSON.parse(stdout).execution.execution_args, { cpu_limit: '500m', env_vars: { cpu_request: 'mine' } });
  }
  const help = await run(['deploy', '--help']);
  assert.match(help.stderr, /--cpu-limit/);
  assert.doesNotMatch(help.stdout + help.stderr, /cpu-request|memory-request/);
});
