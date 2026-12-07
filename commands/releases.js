const { ApiClient } = require('../lib/api-client');
const output = require('../lib/output');
const { unwrapMany, unwrapOne } = require('../lib/command-utils');

// Workloads have releases; static sites have versions
// (docs/static_sites_trd.md section 8). The deployment's `kind` decides.
async function deploymentKind(client, slug) {
  const deployment = unwrapOne(await client.getDeployment(slug));
  return deployment?.kind || 'workload';
}

function releasesCommand(program) {
  program.command('releases <slug>')
    .description('List immutable deployment releases (static sites: versions, with the live one marked)')
    .option('--limit <count>', 'Maximum rows', '20')
    .option('--before-sequence <sequence>')
    .option('--sequence <sequence>', 'Fetch one release with its masked manifest (static sites: one version)')
    .option('--files', 'Static sites with --sequence: include the first page of the file manifest')
    .action(async (slug, options) => {
      const client = new ApiClient();
      if (await deploymentKind(client, slug) === 'static_site') {
        if (options.sequence) {
          const payload = await client.getStaticVersion(slug, options.sequence, options.files ? { files: 1 } : undefined);
          return output.emit({ version: payload?.version, ...(payload?.files ? { files: payload.files, next_cursor: payload.next_cursor } : {}) });
        }
        const payload = await client.listStaticVersions(slug, { limit: options.limit, cursor: options.beforeSequence });
        return output.emit({ versions: payload?.versions || [] });
      }
      if (options.sequence) {
        return output.emit({ release: unwrapOne(await client.get(`/api/deployments/${encodeURIComponent(slug)}/releases/${encodeURIComponent(options.sequence)}`)) });
      }
      output.emit({ releases: unwrapMany(await client.listReleases(slug, { limit: options.limit, before_sequence: options.beforeSequence })) });
    });
}

module.exports = { releasesCommand, deploymentKind };
