const fs = require('fs');
const path = require('path');
const output = require('../lib/output');
const { AfError } = require('../lib/errors');
const { confirm, durationMs, positiveInteger } = require('../lib/command-utils');
const { StorageClient, parseBucketPath, humanBytes } = require('../lib/storage-client');
const { bucketRow } = require('./bucket');

const MAX_LINK_SECONDS = 604800;

// cp has exactly one local side. An explicit af:// prefix marks a remote
// path; otherwise a source that exists on disk means upload.
function resolveCopy(src, dst, exists = fs.existsSync) {
  const srcRemote = String(src).startsWith('af://');
  const dstRemote = String(dst).startsWith('af://');
  if (srcRemote && dstRemote) throw new AfError('Copying between buckets is not supported by cp yet', { code: 'validation_failed' });
  if (!srcRemote && (dstRemote || exists(src))) {
    return { direction: 'upload', local: src, remote: parseBucketPath(dst) };
  }
  return { direction: 'download', local: dst, remote: parseBucketPath(src) };
}

function uploadKey(remoteKey, localPath) {
  if (!remoteKey || remoteKey.endsWith('/')) return `${remoteKey}${path.basename(localPath)}`;
  return remoteKey;
}

function downloadPath(localPath, key) {
  const name = path.posix.basename(key);
  if (localPath.endsWith(path.sep) || localPath.endsWith('/')) return path.join(localPath, name);
  try {
    if (fs.statSync(localPath).isDirectory()) return path.join(localPath, name);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return localPath;
}

function linkSeconds(value) {
  const days = String(value).trim().match(/^(\d+)d$/);
  const seconds = days ? Number(days[1]) * 86_400 : Math.ceil(durationMs(value) / 1000);
  if (seconds < 60 || seconds > MAX_LINK_SECONDS) {
    throw new AfError('--expires must be between 1m and 7d', { code: 'validation_failed' });
  }
  return seconds;
}

function showProgress() {
  return Boolean(process.stderr.isTTY) && output.currentFormat() === 'table';
}

function filesCommands(program) {
  program.command('ls [path]')
    .description('List buckets, or files and folders at <bucket>/<prefix>')
    .option('--all', 'Follow every page instead of stopping at the first')
    .option('--limit <n>', 'Entries per page', '1000')
    .option('--cursor <cursor>', 'Continue from a previous next_cursor')
    .action(async (target, options) => {
      const client = new StorageClient();
      if (!target) {
        const buckets = await client.listBuckets();
        output.emit({ resource: 'buckets', items: output.currentFormat() === 'table' ? buckets.map(bucketRow) : buckets });
        return;
      }
      const { bucket, key } = parseBucketPath(target);
      const limit = positiveInteger(options.limit, '--limit');
      let cursor = options.cursor;
      const files = [];
      const folders = [];
      let nextCursor = null;
      do {
        const page = await client.list(bucket, { prefix: key, cursor, limit });
        files.push(...(page?.files || []));
        folders.push(...(page?.folders || []));
        nextCursor = page?.next_cursor || null;
        cursor = nextCursor;
      } while (options.all && nextCursor);

      if (output.currentFormat() === 'table') {
        const rows = [
          ...folders.map((folder) => ({ name: folder, size: '', modified: '' })),
          ...files.map((file) => ({ name: file.key, size: humanBytes(file.size), modified: file.last_modified || '' })),
        ];
        if (nextCursor) output.note(`More results: af-cli ls ${target} --cursor ${nextCursor} (or --all)`);
        output.emit({ bucket, prefix: key, items: rows });
        return;
      }
      output.emit({ bucket, prefix: key, folders, files, next_cursor: nextCursor });
    });

  program.command('cp <src> <dst>')
    .description('Upload a local file to <bucket>/<key>, or download <bucket>/<key> to a local path')
    .option('--content-type <type>', 'MIME type for uploads (detected from the extension by default)')
    .action(async (src, dst, options) => {
      const client = new StorageClient();
      const plan = resolveCopy(src, dst);
      const { bucket, key } = plan.remote;
      if (plan.direction === 'upload') {
        const stat = fs.statSync(plan.local);
        if (!stat.isFile()) throw new AfError(`${plan.local} is not a file`, { code: 'validation_failed' });
        const objectKey = uploadKey(key, plan.local);
        const result = await client.upload(bucket, objectKey, plan.local, { progress: showProgress(), contentType: options.contentType });
        if (result?.url) output.note(`Public URL: ${result.url}`);
        output.emit({ uploaded: { bucket, key: objectKey, ...result } });
        return;
      }
      if (!key || key.endsWith('/')) {
        throw new AfError('Download needs a file key, e.g. af-cli cp avatars/cat.png .', { code: 'validation_failed' });
      }
      const destination = downloadPath(plan.local, key);
      const result = await client.download(bucket, key, destination, { progress: showProgress() });
      output.emit({ downloaded: result });
    });

  program.command('rm <path>')
    .description('Delete a file at <bucket>/<key>, or a folder with --recursive')
    .option('-r, --recursive', 'Delete every file under the prefix')
    .action(async (target, options, command) => {
      const client = new StorageClient();
      const { bucket, key } = parseBucketPath(target);
      if (options.recursive) {
        const prefix = key && !key.endsWith('/') ? `${key}/` : key;
        const scope = prefix ? `every file under ${bucket}/${prefix}` : `every file in bucket ${bucket}`;
        await confirm(`Delete ${scope}? This cannot be undone.`, command.optsWithGlobals().yes);
        output.emit({ bucket, prefix, ...(await client.deletePrefix(bucket, prefix)) });
        return;
      }
      if (!key || key.endsWith('/')) {
        throw new AfError('rm needs a file key; use --recursive to delete a folder', { code: 'validation_failed' });
      }
      output.emit(await client.deleteFile(bucket, key));
    });

  program.command('share <path>')
    .description('Create an expiring link to <bucket>/<key> (download by default, --upload for a one-time upload link)')
    .option('--expires <duration>', 'Link lifetime, e.g. 15m, 1h, 1d (max 7d)', '1h')
    .option('--download', 'Make browsers download the file instead of displaying it')
    .option('--upload', 'Create a one-time upload (PUT) link instead')
    .option('--max-bytes <n>', 'Size cap for an upload link')
    .action(async (target, options) => {
      const { bucket, key } = parseBucketPath(target);
      if (!key || key.endsWith('/')) throw new AfError('share needs a file key, e.g. avatars/cat.png', { code: 'validation_failed' });
      const body = { key, method: options.upload ? 'PUT' : 'GET', expires_in: linkSeconds(options.expires) };
      if (options.upload) {
        if (options.maxBytes) body.max_bytes = positiveInteger(options.maxBytes, '--max-bytes');
      } else {
        body.download = Boolean(options.download);
      }
      const link = await new StorageClient().link(bucket, body);
      if (options.upload) output.note(`Upload with: curl --fail -T ./file '${link.url}'`);
      output.emit({ bucket, key, method: body.method, ...link });
    });
}

module.exports = { filesCommands, resolveCopy, uploadKey, downloadPath, linkSeconds };
