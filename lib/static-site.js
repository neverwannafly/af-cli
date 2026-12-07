// Local side of static site deploys (docs/static_sites_trd.md sections 4 and 9.2):
// walk a directory, hash files with a worker pool, write a tar.gz for the
// archive path, and PUT bytes to signed upload links.
const dns = require('dns');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { Worker } = require('worker_threads');
const zlib = require('zlib');
const { AfError } = require('./errors');
const { hashFile } = require('./static-site-hash');

const SKIP_DIRS = new Set(['.git', 'node_modules']);
const SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db']);
const UPLOAD_CONCURRENCY = 8;
const UPLOAD_ATTEMPTS = 4;
const RETRY_BASE_MS = 500;

// Walks root and returns regular files sorted by manifest path. .git and
// node_modules directories and .DS_Store / Thumbs.db files are skipped;
// symlinks are never followed (reported in skippedSymlinks).
async function collectFiles(root) {
  const base = path.resolve(root);
  let stat;
  try { stat = await fs.promises.stat(base); } catch (error) {
    throw new AfError(`Directory not found: ${root}`, { code: 'validation_failed', cause: error });
  }
  if (!stat.isDirectory()) throw new AfError(`Not a directory: ${root}`, { code: 'validation_failed' });

  const files = [];
  const skippedSymlinks = [];
  let ignored = 0;
  const pending = [''];
  while (pending.length) {
    const relDir = pending.pop();
    const entries = await fs.promises.readdir(path.join(base, relDir), { withFileTypes: true });
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) { skippedSymlinks.push(rel); continue; }
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) { ignored += 1; continue; }
        pending.push(rel);
      } else if (entry.isFile()) {
        if (SKIP_FILES.has(entry.name)) { ignored += 1; continue; }
        const abs = path.join(base, ...rel.split('/'));
        files.push({ path: rel.normalize('NFC'), abs, size: (await fs.promises.stat(abs)).size });
      }
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { root: base, files, skippedSymlinks, ignored };
}

function hashConcurrency(count) {
  const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.min(cores, 8, count));
}

// Adds sha256 and size to each file using a pool of worker threads. Small
// sets are hashed inline, where worker start-up would cost more than it saves.
async function hashFiles(files, { onProgress, workers } = {}) {
  if (files.length === 0) return files;
  const size = workers ?? (files.length < 32 ? 0 : hashConcurrency(files.length));
  let done = 0;
  const record = (file, result) => {
    file.sha256 = result.sha256;
    file.size = result.size;
    done += 1;
    if (onProgress) onProgress(done, files.length);
  };
  if (size === 0) {
    for (const file of files) record(file, await hashFile(file.abs));
    return files;
  }

  const pool = Array.from({ length: size }, () => new Worker(path.join(__dirname, 'static-site-hash-worker.js')));
  try {
    await new Promise((resolve, reject) => {
      let next = 0;
      let finished = 0;
      let failed = false;
      const dispatch = (worker) => {
        if (next >= files.length) return;
        const id = next;
        next += 1;
        worker.postMessage({ id, file: files[id].abs });
      };
      for (const worker of pool) {
        worker.on('message', (message) => {
          if (failed) return;
          if (message.error) {
            failed = true;
            reject(new AfError(`Could not read ${files[message.id].path}: ${message.error}`, { code: 'validation_failed' }));
            return;
          }
          record(files[message.id], message);
          finished += 1;
          if (finished === files.length) resolve();
          else dispatch(worker);
        });
        worker.on('error', (error) => { if (!failed) { failed = true; reject(error); } });
        dispatch(worker);
      }
    });
  } finally {
    await Promise.all(pool.map((worker) => worker.terminate()));
  }
  return files;
}

// --- tar.gz (ustar, with pax path records for long or non-ASCII names) ---

function tarHeader(name, size, mtime, type = '0') {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 'ascii');
  header.write('0000000\0', 108, 'ascii');
  header.write('0000000\0', 116, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  header.write(`${Math.max(0, Math.floor(mtime)).toString(8).padStart(11, '0')}\0`, 136, 'ascii');
  header.write('        ', 148, 'ascii');
  header.write(type, 156, 'ascii');
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return header;
}

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (String(length).length + Buffer.byteLength(body) !== length) length += 1;
  return Buffer.from(`${length}${body}`, 'utf8');
}

function padding(size) {
  const remainder = size % 512;
  return remainder ? Buffer.alloc(512 - remainder) : null;
}

async function* tarEntries(files) {
  for (const file of files) {
    const stat = await fs.promises.stat(file.abs);
    const mtime = stat.mtimeMs / 1000;
    let name = file.path;
    if (Buffer.byteLength(name) > 100 || !/^[\x20-\x7e]*$/.test(name)) {
      const pax = paxRecord('path', file.path);
      yield tarHeader('PaxHeader', pax.length, mtime, 'x');
      yield pax;
      const pad = padding(pax.length);
      if (pad) yield pad;
      name = Buffer.from(file.path).subarray(0, 100).toString('latin1').replace(/[^\x20-\x7e]/g, '_');
    }
    yield tarHeader(name, stat.size, mtime);
    let written = 0;
    for await (const chunk of fs.createReadStream(file.abs)) {
      written += chunk.length;
      yield chunk;
    }
    if (written !== stat.size) throw new AfError(`${file.path} changed while it was being archived`, { code: 'validation_failed' });
    const pad = padding(written);
    if (pad) yield pad;
  }
  yield Buffer.alloc(1024);
}

// Writes files as a gzip tar to a temporary file; returns { path, size }.
async function createArchive(files, { tmpDir = os.tmpdir() } = {}) {
  const dir = await fs.promises.mkdtemp(path.join(tmpDir, 'af-static-'));
  const target = path.join(dir, 'site.tar.gz');
  await pipeline(Readable.from(tarEntries(files)), zlib.createGzip({ level: 6 }), fs.createWriteStream(target));
  const { size } = await fs.promises.stat(target);
  return { path: target, size, cleanup: () => fs.promises.rm(dir, { recursive: true, force: true }) };
}

// --- signed PUT ---

// *.localhost does not resolve through the system resolver on every platform
// (local k3d serves signed links on <tenant>.files.localhost), so map it to
// loopback the way browsers and curl do.
function localhostAwareLookup(hostname, options, callback) {
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    if (options && options.all) return callback(null, [{ address: '127.0.0.1', family: 4 }]);
    return callback(null, '127.0.0.1', 4);
  }
  return dns.lookup(hostname, options, callback);
}

// PUTs a file (or buffer) to a signed URL without API credentials.
// Resolves { status, body }; rejects only on transport errors.
function putSignedUrl(url, { file, buffer, size, contentType = 'application/octet-stream', timeoutMs = 300_000 }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport = target.protocol === 'https:' ? https : http;
    const request = transport.request(target, {
      method: 'PUT',
      lookup: localhostAwareLookup,
      headers: { 'Content-Type': contentType, 'Content-Length': buffer ? buffer.length : size },
      timeout: timeoutMs,
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { if (body.length < 4096) body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body }));
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('upload timed out')));
    request.on('error', reject);
    if (buffer) {
      request.end(buffer);
      return;
    }
    const stream = fs.createReadStream(file);
    stream.on('error', (error) => request.destroy(error));
    stream.pipe(request);
  });
}

function retryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

function delayMs(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

// Uploads one blob with retries. Outcome: 'uploaded' | 'ambiguous' (a retry
// was refused after an attempt whose response was lost; finalize decides).
async function putWithRetry(url, file, { attempts = UPLOAD_ATTEMPTS, baseMs = RETRY_BASE_MS } = {}) {
  let lostResponse = false;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await putSignedUrl(url, { file: file.abs, size: file.size });
      if (response.status >= 200 && response.status < 300) return 'uploaded';
      if (!retryableStatus(response.status)) {
        if (lostResponse) return 'ambiguous';
        const changed = /SHA256Mismatch|ContentSHA256/i.test(response.body);
        throw new AfError(changed
          ? `${file.path} changed after it was hashed; rerun the deploy`
          : `Upload of ${file.path} was rejected (HTTP ${response.status})`, {
          code: 'upload_failed', details: { path: file.path, status: response.status, body: response.body.slice(0, 500) },
        });
      }
      lastError = new AfError(`Upload of ${file.path} failed (HTTP ${response.status})`, {
        code: 'upload_failed', details: { path: file.path, status: response.status },
      });
    } catch (error) {
      if (error instanceof AfError) throw error;
      lostResponse = true;
      lastError = new AfError(`Upload of ${file.path} failed: ${error.message}`, {
        code: 'upload_failed', details: { path: file.path }, cause: error,
      });
    }
    if (attempt < attempts) await delayMs(baseMs * 2 ** (attempt - 1));
  }
  throw lastError;
}

// Runs fn over items with at most `concurrency` in flight; the first error
// stops new work and is rethrown after in-flight calls settle.
async function runPool(items, concurrency, fn) {
  let next = 0;
  let failure = null;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!failure && next < items.length) {
      const index = next;
      next += 1;
      try { await fn(items[index], index); } catch (error) { failure = failure || error; }
    }
  });
  await Promise.all(workers);
  if (failure) throw failure;
}

module.exports = {
  SKIP_DIRS, SKIP_FILES, UPLOAD_CONCURRENCY,
  collectFiles, hashFiles, createArchive, tarHeader, paxRecord,
  putSignedUrl, putWithRetry, runPool, localhostAwareLookup,
};
