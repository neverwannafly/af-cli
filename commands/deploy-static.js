// af-cli deploy static [dir] (docs/static_sites_trd.md sections 4, 8 and 9.2).
//
// Manifest mode (default): walk the directory, hash every file, send the
// manifest, PUT only the files the server does not already have, finalize.
// Archive mode (--archive): one tar.gz, one PUT, the server unpacks it.
const packageJson = require('../package.json');
const { ApiClient } = require('../lib/api-client');
const output = require('../lib/output');
const { AfError } = require('../lib/errors');
const { durationMs, positiveInteger, validateName, delay } = require('../lib/command-utils');
const {
  UPLOAD_CONCURRENCY, collectFiles, hashFiles, createArchive, putSignedUrl, putWithRetry, runPool,
} = require('../lib/static-site');

const OPEN_STATUSES = new Set(['uploading', 'building', 'processing']);
const LINKS_PAGE = 1000;
// After an async finalize marks the version ready, activation follows in
// the same job; give it this long before reporting "ready, not live".
const ACTIVATION_GRACE_MS = 15_000;

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

const LIMIT_CODES = new Set(['static_site_size_limit', 'static_site_file_limit']);

// Both 413s carry details {limit, actual, unit} with unit "bytes" or "files".
// actual can be missing, or a lower bound when the server stopped counting.
function describeLimit(details) {
  if (!details || (details.unit !== 'bytes' && details.unit !== 'files')) return null;
  const limit = Number(details.limit);
  if (!Number.isFinite(limit) || limit <= 0) return null;
  const actual = Number(details.actual);
  const fmt = details.unit === 'bytes' ? formatBytes : (n) => `${n.toLocaleString('en-US')} files`;
  return Number.isFinite(actual) && actual > 0 ? `${fmt(actual)}, limit ${fmt(limit)}` : `limit ${fmt(limit)}`;
}

// Adds the numbers from a limit error's details to its message (the JSON
// output keeps details as the server sent them).
function withLimitDetails(error) {
  if (!(error instanceof AfError) || !LIMIT_CODES.has(error.code)) return error;
  const summary = describeLimit(error.details);
  if (summary && !error.message.includes(summary)) error.message = `${error.message} (${summary})`;
  return error;
}

function resolveStaticOptions(options, parentOptions = {}) {
  const name = options.name || parentOptions.name;
  validateName(name);
  const groupName = options.group || parentOptions.group;
  const groupId = options.groupId || parentOptions.groupId;
  if (groupName && groupId) throw new AfError('Provide at most one of --group or --group-id', { code: 'validation_failed' });
  const timeout = options.timeout || parentOptions.timeout || '10m';
  durationMs(timeout);
  return {
    name,
    visibility: options.private ? 'private_access' : 'public_access',
    activate: options.activate !== false,
    archive: Boolean(options.archive),
    replace: Boolean(options.replace),
    ref: options.ref || 'local',
    deploymentGroupId: groupId ? positiveInteger(groupId, '--group-id') : undefined,
    deploymentGroupName: groupName,
    timeout,
  };
}

function deployBody(resolved, source) {
  const body = {
    name: resolved.name,
    visibility: resolved.visibility,
    source,
    ref: resolved.ref,
    activate: resolved.activate,
    replace: resolved.replace || undefined,
    deployment_group_id: resolved.deploymentGroupId,
    deployment_group_name: resolved.deploymentGroupName,
    client: { name: 'af-cli', version: packageJson.version },
  };
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined));
}

// Uploads every missing blob. The first page of links comes with the deploy
// response; when links_next is set, the rest are requested in pages of
// manifest shas (the server returns links only for the ones still missing).
async function uploadMissing(client, slug, sequence, upload, files) {
  const bySha = new Map();
  for (const file of files) if (!bySha.has(file.sha256)) bySha.set(file.sha256, file);
  const missingCount = upload?.missing_count || 0;
  const stats = { missing: missingCount, uploaded: 0, uploaded_bytes: 0, ambiguous: 0, uploadedShas: new Set() };
  if (!upload || missingCount === 0) return stats;

  const linked = new Set();
  const remaining = [...bySha.keys()];
  let links = upload.links || [];
  let more = Boolean(upload.links_next);
  let progressAt = 0;
  while (links.length) {
    const page = links.filter((link) => !linked.has(link.sha256));
    page.forEach((link) => linked.add(link.sha256));
    await runPool(page, UPLOAD_CONCURRENCY, async (link) => {
      const file = bySha.get(link.sha256);
      if (!file) throw new AfError(`Server sent a link for an unknown file ${link.sha256}`, { code: 'internal_error' });
      const outcome = await putWithRetry(link.url, file);
      if (outcome === 'ambiguous') stats.ambiguous += 1;
      stats.uploaded += 1;
      stats.uploaded_bytes += file.size;
      stats.uploadedShas.add(link.sha256);
      if (Date.now() - progressAt > 1000 || stats.uploaded === missingCount) {
        progressAt = Date.now();
        output.note(`Uploaded ${stats.uploaded}/${missingCount} files (${formatBytes(stats.uploaded_bytes)})`);
      }
    });
    links = [];
    while (more && !links.length && linked.size < missingCount) {
      const batch = [];
      while (remaining.length && batch.length < LINKS_PAGE) {
        const sha = remaining.shift();
        if (!linked.has(sha)) batch.push(sha);
      }
      if (!batch.length) break;
      const response = await client.staticVersionLinks(slug, sequence, batch);
      links = response?.links || [];
      if (!remaining.length) more = false;
    }
  }
  return stats;
}

async function pollVersion(client, slug, sequence, { activate, timeoutAt, pollMs = 1000 }) {
  let version;
  let payload;
  let readyAt = null;
  while (Date.now() < timeoutAt) {
    payload = await client.getStaticVersion(slug, sequence);
    version = payload?.version;
    if (version && !OPEN_STATUSES.has(version.status)) {
      if (version.status !== 'ready' || !activate || version.live) return payload;
      readyAt = readyAt || Date.now();
      if (Date.now() - readyAt > ACTIVATION_GRACE_MS) return payload;
      output.note(`Version ${sequence}: ready, activating`);
    } else {
      output.note(`Version ${sequence}: ${version?.status || 'waiting'}`);
    }
    await delay(pollMs);
  }
  throw new AfError(`Timed out waiting for version ${sequence} to finish processing`, {
    code: 'timeout', details: { sequence, version: version || 'inconclusive' },
  });
}

function versionFailure(version, sequence) {
  if (version.status === 'failed') {
    const code = version.error_code || 'build_failed';
    return new AfError(version.error_message || `Version ${sequence} failed (${code})`, { code, details: { version } });
  }
  if (version.status === 'expired' && version.error_code !== 'duplicate_of_live') {
    return new AfError(`Version ${sequence} expired before it was ready`, { code: 'upload_expired', details: { version } });
  }
  return null;
}

async function finalizeAndWait(client, slug, sequence, resolved) {
  const timeoutAt = Date.now() + durationMs(resolved.timeout);
  const { status, payload } = await client.finalizeStaticVersion(slug, sequence, {});
  let version = payload?.version;
  let noop = Boolean(payload?.noop);
  let url = payload?.url || null;
  let deployment = payload?.deployment;
  if (status === 202 || OPEN_STATUSES.has(version?.status)) {
    output.note(`Version ${sequence}: processing on the server`);
    const polled = await pollVersion(client, slug, sequence, { activate: resolved.activate, timeoutAt });
    version = polled.version;
    const failure = versionFailure(version, sequence);
    if (failure) throw failure;
    if (version.status === 'expired') noop = true;
    url = polled.url || url;
    deployment = polled.deployment || deployment;
  }
  return { version, noop, url, deployment };
}

function summaryLine({ uploaded, reused, uploadedBytes, totalFiles, mode }) {
  if (mode === 'archive') return `Uploaded archive of ${totalFiles} files (${formatBytes(uploadedBytes)})`;
  return `${uploaded} uploaded (${formatBytes(uploadedBytes)}), ${reused} reused, ${totalFiles} files total`;
}

async function deployStatic(dir, resolved, options = {}) {
  try {
    return await runDeployStatic(dir, resolved, options);
  } catch (error) {
    throw withLimitDetails(error);
  }
}

async function runDeployStatic(dir, resolved, { client = new ApiClient() } = {}) {
  const root = dir || '.';
  const { files, skippedSymlinks, ignored } = await collectFiles(root);
  if (!files.length) throw new AfError(`No files to deploy in ${root}`, { code: 'validation_failed' });
  if (skippedSymlinks.length) output.warn(`Skipped ${skippedSymlinks.length} symlink(s), e.g. ${skippedSymlinks[0]}`);
  if (ignored) output.note(`Ignored ${ignored} entries (.git, node_modules, .DS_Store, Thumbs.db)`);

  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  let accepted;
  let stats;
  let mode;

  if (resolved.archive) {
    mode = 'archive';
    output.note(`Packing ${files.length} files (${formatBytes(totalBytes)})`);
    const archive = await createArchive(files);
    try {
      accepted = await client.deployStaticSite({ ...deployBody(resolved, 'archive'), archive: { size: archive.size } });
      const slug = accepted.deployment.slug;
      if (!accepted.archive_url) throw new AfError('The server did not return an archive upload link', { code: 'internal_error', details: accepted });
      output.note(`Uploading archive (${formatBytes(archive.size)}) as version ${accepted.version.sequence} of ${slug}`);
      await putArchive(accepted.archive_url, archive);
      stats = { uploaded: files.length, reused: 0, uploaded_bytes: archive.size, archive_bytes: archive.size };
    } finally {
      await archive.cleanup();
    }
  } else {
    mode = 'manifest';
    let hashedAt = 0;
    await hashFiles(files, {
      onProgress: (done, total) => {
        if (done === total || Date.now() - hashedAt > 1000) { hashedAt = Date.now(); output.note(`Hashed ${done}/${total} files`); }
      },
    });
    const manifest = files.map((file) => ({ path: file.path, sha256: file.sha256, size: file.size }));
    accepted = await client.deployStaticSite({ ...deployBody(resolved, 'upload'), files: manifest });
    const slug = accepted.deployment.slug;
    output.note(`Version ${accepted.version.sequence} of ${slug}: ${accepted.upload?.missing_count || 0} of ${new Set(files.map((f) => f.sha256)).size} unique files to upload`);
    const upload = await uploadMissing(client, slug, accepted.version.sequence, accepted.upload, files);
    stats = {
      uploaded: upload.uploaded,
      reused: files.filter((file) => !upload.uploadedShas.has(file.sha256)).length,
      uploaded_bytes: upload.uploaded_bytes,
    };
  }

  for (const warning of accepted.warnings || []) output.warn(typeof warning === 'string' ? warning : (warning.message || JSON.stringify(warning)));

  const slug = accepted.deployment.slug;
  const sequence = accepted.version.sequence;
  const result = await finalizeAndWait(client, slug, sequence, resolved);
  const deployment = { ...accepted.deployment, ...(result.deployment || {}) };
  const live = Boolean(result.version?.live);
  const url = result.url || deployment.url || deployment.deploy_url || null;

  output.note(summaryLine({ uploaded: stats.uploaded, reused: stats.reused, uploadedBytes: stats.uploaded_bytes, totalFiles: files.length, mode }));
  if (result.noop) output.note(`No changes: identical content is already live${url ? ` at ${url}` : ''}`);
  else if (live) output.note(`Live at ${url}`);
  else if (!resolved.activate) output.note(`Version ${sequence} is ready but not live. Activate it with: af-cli rollback ${slug} ${sequence}`);
  else output.warn(`Version ${sequence} is ${result.version?.status || 'unknown'} but not live yet; check af-cli releases ${slug}`);

  return {
    deployment: { slug, name: deployment.name, kind: deployment.kind || 'static_site', created: Boolean(accepted.deployment.created), visibility: deployment.visibility },
    version: result.version,
    live,
    noop: result.noop,
    url,
    mode,
    files: { total: files.length, bytes: totalBytes, uploaded: stats.uploaded, reused: stats.reused, uploaded_bytes: stats.uploaded_bytes },
    warnings: accepted.warnings || [],
  };
}

async function putArchive(url, archive) {
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const response = await putSignedUrl(url, { file: archive.path, size: archive.size, contentType: 'application/gzip' });
      if (response.status >= 200 && response.status < 300) return;
      lastError = new AfError(`Archive upload failed (HTTP ${response.status})`, {
        code: 'upload_failed', details: { status: response.status, body: response.body.slice(0, 500) },
      });
      if (response.status < 500 && response.status !== 408 && response.status !== 429) throw lastError;
    } catch (error) {
      if (error instanceof AfError && error.details?.status && error.details.status < 500) throw error;
      lastError = error instanceof AfError ? error : new AfError(`Archive upload failed: ${error.message}`, { code: 'upload_failed', cause: error });
    }
    if (attempt < 4) await delay(500 * 2 ** (attempt - 1));
  }
  throw lastError;
}

function deployStaticCommand(deploy) {
  deploy.command('static [dir]')
    .description('Deploy a directory of static files (default: current directory) as a static site')
    .option('--name <name>', 'Site name')
    .option('--private', 'Only signed-in members of the account can view the site')
    .option('--no-activate', 'Upload and verify the version without making it live')
    .option('--archive', 'Upload one tar.gz instead of individual files (server unpacks it)')
    .option('--replace', 'Expire an open upload of this site and start a new version')
    .option('--ref <ref>', 'Free-form label stored on the version', 'local')
    .option('--group <name>', 'Deployment group name')
    .option('--group-id <id>', 'Deployment group id')
    .option('--timeout <duration>', 'Deadline for server-side processing', '10m')
    .action(async (dir, options, command) => {
      // `deploy` owns --name/--group/--timeout too and parses them first.
      const parentOptions = command.parent?.opts?.() || {};
      const explicit = (key) => command.getOptionValueSource?.(key) === 'cli';
      const resolved = resolveStaticOptions({
        ...options,
        timeout: explicit('timeout') ? options.timeout : undefined,
      }, { ...parentOptions, timeout: command.parent?.getOptionValueSource?.('timeout') === 'cli' ? parentOptions.timeout : undefined });
      output.emit(await deployStatic(dir, resolved));
    });
}

module.exports = {
  deployStaticCommand, deployStatic, resolveStaticOptions, deployBody, uploadMissing, finalizeAndWait, formatBytes,
  describeLimit, withLimitDetails,
};
