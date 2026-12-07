const { ApiClient } = require('../lib/api-client');
const output = require('../lib/output');
const { AfError } = require('../lib/errors');
const { positiveInteger, durationMs, delay, confirm } = require('../lib/command-utils');
const { deploymentKind } = require('./releases');

async function waitForRollbackVerification(client, slug, releaseId, timeout) {
  const deadline = Date.now() + durationMs(timeout);
  let verification;
  while (Date.now() < deadline) {
    try { verification = await client.getVerification(slug); } catch (error) { if (error.code !== 'not_found') throw error; }
    if (!verification || String(verification.requested_release_id) !== String(releaseId)) {
      await delay(1000);
      continue;
    }
    if (verification?.state === 'converged') return verification;
    if (verification?.state === 'failed') throw new AfError(verification.detail?.message || 'Rollback verification failed', { code: 'deployment_verification_failed', details: verification });
    await delay(1000);
  }
  throw new AfError('Timed out waiting for rollback verification', { code: 'timeout', details: { verification: verification || 'inconclusive' } });
}

function rollbackCommand(program) {
  program.command('rollback <slug> <release-sequence>')
    .description('Create a forward rollback release; current secrets and storage are retained (static sites: make a previous version live)')
    .option('--wait', 'Wait for server-side verification of the rollback release')
    .option('--timeout <duration>', 'Wait deadline', '10m')
    .action(async (slug, sequence, options, command) => {
      const releaseSequence = positiveInteger(sequence, 'release-sequence');
      // Confirm before any network call so a declined prompt never touches the API.
      await confirm(`Roll ${slug} back to release ${sequence}? (workloads: a forward rollback release; static sites: version ${sequence} goes live)`, command.optsWithGlobals().yes);
      const client = new ApiClient();
      if (await deploymentKind(client, slug) === 'static_site') {
        // Activation is one pointer flip on the server; there is nothing to wait for.
        const result = await client.activateStaticVersion(slug, releaseSequence);
        if (result?.url) output.note(`Version ${sequence} is live at ${result.url}`);
        return output.emit({ ...result, kind: 'static_site' });
      }
      const result = await client.rollback(slug, releaseSequence);
      const releaseData = result?.release?.data || result?.release;
      const release = releaseData?.attributes ? { id: releaseData.id, ...releaseData.attributes } : releaseData;
      let verification = null;
      if (options.wait) verification = await waitForRollbackVerification(client, slug, release.id, options.timeout);
      output.emit({ ...result, verification });
    });
}

module.exports = { rollbackCommand, waitForRollbackVerification };
