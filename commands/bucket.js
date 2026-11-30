const output = require('../lib/output');
const { AfError } = require('../lib/errors');
const { confirm } = require('../lib/command-utils');
const { StorageClient, humanBytes } = require('../lib/storage-client');

function bucketRow(bucket) {
  return {
    name: bucket.name,
    visibility: bucket.visibility,
    status: bucket.status,
    size: humanBytes(bucket.bytes_used),
    files: bucket.object_count,
    public_url: bucket.public_base_url || '',
  };
}

function keyRow(key) {
  return {
    id: key.id,
    name: key.name,
    access_key_id: key.access_key_id,
    permission: key.permission,
    buckets: key.scope === 'selected' ? (key.buckets || []).join(',') : 'all',
    managed: Boolean(key.managed),
    last_used_at: key.last_used_at || '',
  };
}

// Deployments are the common case, so try a deployment first and fall back to
// a function unless --type says otherwise.
async function attachTo(client, bucket, target, options) {
  const body = (type) => ({
    attachable_type: type,
    attachable_id: target,
    permission: options.readOnly ? 'read' : 'read_write',
    redeploy: options.redeploy !== false,
  });
  if (options.type) return client.attach(bucket, body(options.type));
  try {
    return await client.attach(bucket, body('deployment'));
  } catch (error) {
    if (error.code !== 'not_found' || error.details?.storage_code !== 'attachable_not_found') throw error;
    return client.attach(bucket, body('function'));
  }
}

function bucketCommand(program) {
  const bucket = program.command('bucket')
    .description('Manage storage buckets (S3-compatible): create, ls, rm, attach, detach, keys');

  bucket.command('create <name>')
    .description('Create a bucket; private unless --public')
    .option('--public', 'Make every file readable at a permanent public URL')
    .action(async (name, options) => {
      const client = new StorageClient();
      const created = await client.createBucket(name, options.public ? 'public' : 'private');
      output.note(`Created bucket ${created.name}. Upload with: af-cli cp ./file ${created.name}/`);
      output.emit({ bucket: created });
    });

  bucket.command('ls')
    .description('List buckets with size, file count and public URL')
    .action(async () => {
      const client = new StorageClient();
      const buckets = await client.listBuckets();
      const rows = output.currentFormat() === 'table' ? buckets.map(bucketRow) : buckets;
      output.emit({ resource: 'buckets', items: rows });
    });

  bucket.command('rm <name>')
    .description('Delete a bucket and every file in it (cannot be undone)')
    .action(async (name, _options, command) => {
      await confirm(`Delete bucket ${name} and every file in it? This cannot be undone.`, command.optsWithGlobals().yes);
      const client = new StorageClient();
      const deleted = await client.deleteBucket(name);
      output.emit({ bucket: deleted });
    });

  bucket.command('public <name>')
    .description('Make a bucket public (files readable at permanent URLs)')
    .action(async (name) => {
      output.emit({ bucket: await new StorageClient().updateBucket(name, { visibility: 'public' }) });
    });

  bucket.command('private <name>')
    .description('Make a bucket private (files need signed links)')
    .action(async (name) => {
      output.emit({ bucket: await new StorageClient().updateBucket(name, { visibility: 'private' }) });
    });

  bucket.command('revoke-links <name>')
    .description('Invalidate every signed link ever created for a bucket')
    .action(async (name, _options, command) => {
      await confirm(`Revoke every signed link for ${name}?`, command.optsWithGlobals().yes);
      output.emit({ bucket: name, ...(await new StorageClient().revokeLinks(name)) });
    });

  bucket.command('attach <bucket>')
    .description('Connect a bucket to a deployment or function; S3 env vars are injected automatically')
    .requiredOption('--to <name>', 'Deployment or function slug or name')
    .option('--type <type>', 'deployment or function (default: try deployment, then function)')
    .option('--read-only', 'Grant read access only')
    .option('--no-redeploy', 'Do not redeploy now (env vars apply on the next deploy)')
    .action(async (name, options) => {
      if (options.type && !['deployment', 'function'].includes(options.type)) {
        throw new AfError('--type must be deployment or function', { code: 'validation_failed' });
      }
      const client = new StorageClient();
      const attachment = await attachTo(client, name, options.to, options);
      output.note('Injected AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION and APIFRENZY_STORAGE_* env vars.');
      output.emit({ attachment });
    });

  bucket.command('detach <bucket>')
    .description('Disconnect a bucket from a deployment or function')
    .requiredOption('--from <name>', 'Deployment or function slug or name')
    .option('--no-redeploy', 'Do not redeploy now')
    .action(async (name, options) => {
      const client = new StorageClient();
      const attachments = await client.listAttachments(name);
      const target = String(options.from);
      const match = attachments.find((item) => [item.attachable_slug, item.attachable_name, String(item.attachable_id)].includes(target));
      if (!match) {
        throw new AfError(`${target} is not attached to bucket ${name}`, {
          code: 'not_found',
          details: { attached: attachments.map((item) => item.attachable_slug || item.attachable_name) },
        });
      }
      output.emit({ detached: await client.detach(name, match.id, options.redeploy) });
    });

  bucket.command('attachments <bucket>')
    .description('List deployments and functions a bucket is attached to')
    .action(async (name) => {
      output.emit({ resource: 'attachments', items: await new StorageClient().listAttachments(name) });
    });

  const keys = bucket.command('keys')
    .description('Storage keys (access key ID + secret) for S3 tools outside API Frenzy');

  keys.command('ls')
    .description('List storage keys (secrets are never shown again)')
    .action(async () => {
      const items = await new StorageClient().listKeys();
      output.emit({ resource: 'storage_keys', items: output.currentFormat() === 'table' ? items.map(keyRow) : items });
    });

  keys.command('create <name>')
    .description('Create a key; the secret is printed once')
    .option('--bucket <name...>', 'Limit the key to these buckets (default: all buckets)')
    .option('--read-only', 'Read access only')
    .option('--admin', 'Account-wide key that can also create and delete buckets over S3')
    .action(async (name, options) => {
      if (options.admin && options.readOnly) throw new AfError('Choose either --admin or --read-only', { code: 'validation_failed' });
      const buckets = options.bucket || [];
      if (options.admin && buckets.length) throw new AfError('--admin keys are account-wide; drop --bucket', { code: 'validation_failed' });
      const permission = options.admin ? 'admin' : (options.readOnly ? 'read' : 'read_write');
      const key = await new StorageClient().createKey({
        name, permission, scope: buckets.length ? 'selected' : 'all_buckets', buckets,
      });
      output.note('Save the secret now: it is shown only once.');
      output.emit({ storage_key: key });
    });

  keys.command('rotate <id>')
    .description('Issue a new secret for a key (the old secret stops working)')
    .action(async (id, _options, command) => {
      await confirm(`Rotate storage key ${id}? Tools using the old secret will stop working.`, command.optsWithGlobals().yes);
      const key = await new StorageClient().rotateKey(id);
      output.note('Save the new secret now: it is shown only once.');
      output.emit({ storage_key: key });
    });

  keys.command('revoke <id>')
    .description('Revoke a key immediately')
    .action(async (id, _options, command) => {
      await confirm(`Revoke storage key ${id}?`, command.optsWithGlobals().yes);
      output.emit({ storage_key: await new StorageClient().revokeKey(id) });
    });
}

module.exports = { bucketCommand, attachTo, bucketRow };
