const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { ApiClient, authHeaders } = require('./api-client');
const { AfError } = require('./errors');

// Storage API access (docs/storage_trd.md sections 5, 6 and 10.9 in the
// platform repo). Bucket, link, attachment and key calls go to Rails under
// /api. File bytes go to the storage service REST API under /v1, whose base
// URL comes from AF_STORAGE_URL or the bucket's own s3.endpoint.

const STORAGE_CODES = Object.freeze({
  bucket_not_found: 'not_found',
  no_such_bucket: 'not_found',
  no_such_key: 'not_found',
  key_not_found: 'not_found',
  attachable_not_found: 'not_found',
  attachment_not_found: 'not_found',
  bucket_name_taken: 'already_exists',
  bucket_already_owned_by_you: 'already_exists',
  bucket_name_invalid: 'validation_failed',
  bucket_name_reserved: 'validation_failed',
  invalid_bucket_name: 'validation_failed',
  entity_too_large: 'validation_failed',
  too_many_buckets: 'quota_exceeded',
  storage_quota_exceeded: 'quota_exceeded',
  egress_quota_exceeded: 'quota_exceeded',
  bucket_read_only: 'forbidden',
  access_denied: 'forbidden',
  bucket_deleting: 'invalid_state',
  too_many_requests: 'rate_limited',
  slow_down: 'rate_limited',
});

const STORAGE_NEXT = Object.freeze({
  not_found: [{ command: 'af-cli bucket ls', why: 'Check the exact bucket name, then af-cli ls <bucket>/ for file keys.' }],
  already_exists: [{ command: 'af-cli bucket ls', why: 'The bucket name is already used in this account.' }],
  quota_exceeded: [{ command: 'af-cli bucket ls', why: 'Check storage usage; delete files or buckets, or upgrade the plan.' }],
  forbidden: [{ command: 'af-cli bucket ls', why: 'Confirm the bucket and that your team role can change it.' }],
});

function storageError(error) {
  if (!(error instanceof AfError)) return error;
  const mapped = STORAGE_CODES[error.code];
  if (!mapped) return error;
  return new AfError(error.message, {
    code: mapped,
    details: { ...(error.details && typeof error.details === 'object' ? error.details : {}), storage_code: error.code },
    next: STORAGE_NEXT[mapped],
  });
}

async function wrap(promise) {
  try {
    return await promise;
  } catch (error) {
    throw storageError(error);
  }
}

// "avatars/photos/cat.png" -> { bucket: "avatars", key: "photos/cat.png" }.
// An optional af:// prefix makes a remote path explicit.
function parseBucketPath(value) {
  const raw = String(value || '').replace(/^af:\/\//, '');
  const trimmed = raw.replace(/^\/+/, '');
  const slash = trimmed.indexOf('/');
  const bucket = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const key = slash === -1 ? '' : trimmed.slice(slash + 1);
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new AfError(`Invalid bucket path: ${value}. Use <bucket>/<key>, e.g. avatars/photos/cat.png`, { code: 'validation_failed' });
  }
  return { bucket, key };
}

function encodeKey(key) {
  return String(key).replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
}

function humanBytes(bytes) {
  const value = Number(bytes) || 0;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${unit === 0 ? size : size.toFixed(1)} ${units[unit]}`;
}

function progressReporter(label, total, enabled) {
  let sent = 0;
  let lastPrint = 0;
  const print = (final) => {
    if (!enabled) return;
    const now = Date.now();
    if (!final && now - lastPrint < 200) return;
    lastPrint = now;
    const pct = total ? ` ${Math.floor((sent / total) * 100)}%` : '';
    const sizes = total ? `${humanBytes(sent)} / ${humanBytes(total)}` : humanBytes(sent);
    process.stderr.write(`\r${label}${pct} (${sizes})${final ? '\n' : ''}`);
  };
  return {
    transform: () => new Transform({
      transform(chunk, _encoding, callback) {
        sent += chunk.length;
        print(false);
        callback(null, chunk);
      },
      flush(callback) { print(true); callback(); },
    }),
    get sent() { return sent; },
  };
}

class StorageClient {
  constructor(options = {}) {
    this.api = options.apiClient || new ApiClient(options);
    this.storageBaseUrl = (options.storageBaseUrl || process.env.AF_STORAGE_URL || '').replace(/\/+$/, '') || null;
    this.bucketCache = new Map();
  }

  // Rails control plane -------------------------------------------------

  listBuckets() { return wrap(this.api.get('/api/buckets')).then((payload) => payload?.buckets || []); }

  async getBucket(name) {
    if (!this.bucketCache.has(name)) {
      this.bucketCache.set(name, await wrap(this.api.get(`/api/buckets/${encodeURIComponent(name)}`)));
    }
    return this.bucketCache.get(name);
  }

  createBucket(name, visibility) { return wrap(this.api.post('/api/buckets', { name, visibility })); }
  updateBucket(name, body) { return wrap(this.api.request('PATCH', `/api/buckets/${encodeURIComponent(name)}`, { body })); }
  deleteBucket(name) { return wrap(this.api.request('DELETE', `/api/buckets/${encodeURIComponent(name)}`)); }
  revokeLinks(name) { return wrap(this.api.post(`/api/buckets/${encodeURIComponent(name)}/revoke_links`, {})); }
  usage() { return wrap(this.api.get('/api/storage/usage')); }

  link(bucket, body) { return wrap(this.api.post(`/api/buckets/${encodeURIComponent(bucket)}/links`, body)); }

  listAttachments(bucket) {
    return wrap(this.api.get(`/api/buckets/${encodeURIComponent(bucket)}/attachments`)).then((payload) => payload?.attachments || []);
  }

  attach(bucket, body) { return wrap(this.api.post(`/api/buckets/${encodeURIComponent(bucket)}/attachments`, body)); }

  detach(bucket, id, redeploy) {
    return wrap(this.api.request('DELETE', `/api/buckets/${encodeURIComponent(bucket)}/attachments/${encodeURIComponent(id)}`, {
      query: { redeploy: redeploy === false ? 'false' : 'true' },
    }));
  }

  listKeys() { return wrap(this.api.get('/api/storage_keys')).then((payload) => payload?.storage_keys || []); }
  createKey(body) { return wrap(this.api.post('/api/storage_keys', body)); }
  rotateKey(id) { return wrap(this.api.post(`/api/storage_keys/${encodeURIComponent(id)}/rotate`, {})); }
  revokeKey(id) { return wrap(this.api.request('DELETE', `/api/storage_keys/${encodeURIComponent(id)}`)); }

  // Storage service data plane (/v1) -------------------------------------

  async baseUrlFor(bucket) {
    if (this.storageBaseUrl) return this.storageBaseUrl;
    const info = await this.getBucket(bucket);
    const endpoint = info?.s3?.endpoint;
    if (!endpoint) throw new AfError('Storage endpoint unknown; set AF_STORAGE_URL', { code: 'internal_error' });
    return endpoint.replace(/\/+$/, '');
  }

  async dataUrl(bucket, key, query = {}) {
    const base = await this.baseUrlFor(bucket);
    const url = new URL(`${base}/v1/b/${encodeURIComponent(bucket)}${key ? `/${encodeKey(key)}` : ''}`);
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(name, String(value));
    }
    return url;
  }

  headers() {
    if (!this.api.hasSessionToken()) {
      throw new AfError('No token found. Run af-cli login or set AF_TOKEN.', { code: 'unauthorized' });
    }
    return authHeaders(this.api.sessionToken);
  }

  async dataRequest(method, url, options = {}) {
    let response;
    try {
      response = await fetch(url, { method, headers: { Accept: 'application/json', ...this.headers(), ...(options.headers || {}) } });
    } catch (error) {
      throw new AfError(`Unable to reach storage at ${url.origin}: ${error.message}`, { code: 'upstream_unavailable', cause: error });
    }
    if (!response.ok) throw storageError(AfError.fromResponse(response.status, await safeJson(response)));
    return response;
  }

  async list(bucket, { prefix, delimiter = '/', cursor, limit } = {}) {
    const url = await this.dataUrl(bucket, '', { prefix, delimiter, cursor, limit });
    const response = await this.dataRequest('GET', url);
    return safeJson(response);
  }

  async deleteFile(bucket, key) {
    const url = await this.dataUrl(bucket, key);
    await this.dataRequest('DELETE', url);
    return { bucket, key, deleted: true };
  }

  async deletePrefix(bucket, prefix) {
    const url = await this.dataUrl(bucket, '', { prefix });
    const response = await this.dataRequest('DELETE', url);
    return safeJson(response);
  }

  // Streams a local file with a known Content-Length; the service turns large
  // bodies into multipart uploads upstream, so the client never has to.
  async upload(bucket, key, filePath, { progress = false, contentType } = {}) {
    const stat = fs.statSync(filePath);
    const url = await this.dataUrl(bucket, key);
    const reporter = progressReporter(`Uploading ${path.basename(filePath)}`, stat.size, progress);
    const headers = {
      Accept: 'application/json',
      ...this.headers(),
      'Content-Length': String(stat.size),
      ...(contentType ? { 'Content-Type': contentType } : {}),
    };
    const transport = url.protocol === 'https:' ? https : http;
    const { status, body } = await new Promise((resolve, reject) => {
      const request = transport.request(url, { method: 'PUT', headers }, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        response.on('error', reject);
      });
      request.on('error', (error) => reject(new AfError(`Unable to reach storage at ${url.origin}: ${error.message}`, {
        code: 'upstream_unavailable', cause: error,
      })));
      pipeline(fs.createReadStream(filePath), reporter.transform(), request).catch(reject);
    });
    const payload = parseJson(body);
    if (status < 200 || status >= 300) throw storageError(AfError.fromResponse(status, payload));
    return payload || { key, size: stat.size };
  }

  // Downloads to a temp file next to the destination, then renames, so a
  // failed download never leaves a truncated file behind.
  async download(bucket, key, destination, { progress = false } = {}) {
    const url = await this.dataUrl(bucket, key);
    const response = await this.dataRequest('GET', url, { headers: { Accept: '*/*' } });
    const total = Number(response.headers.get('content-length')) || 0;
    const reporter = progressReporter(`Downloading ${path.posix.basename(key)}`, total, progress);
    const temp = `${destination}.af-partial-${process.pid}`;
    try {
      await pipeline(Readable.fromWeb(response.body), reporter.transform(), fs.createWriteStream(temp));
      fs.renameSync(temp, destination);
    } catch (error) {
      fs.rmSync(temp, { force: true });
      throw error;
    }
    return { bucket, key, path: destination, size: reporter.sent, content_type: response.headers.get('content-type') };
  }
}

function parseJson(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

async function safeJson(response) {
  return parseJson(await response.text());
}

module.exports = { StorageClient, parseBucketPath, encodeKey, humanBytes, storageError, STORAGE_CODES };
