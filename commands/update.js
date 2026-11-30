const packageJson = require('../package.json');
const output = require('../lib/output');
const { AfError } = require('../lib/errors');
const updater = require('../lib/updater');

const MANUAL_INSTALL = `npm install -g ${updater.PACKAGE_NAME}@latest`;

function updateCommand(program) {
  program
    .command('update')
    .description('Update af-cli to the latest published version')
    .option('--check', 'Only report whether a newer version is available')
    .option('--auto <mode>', 'Turn background auto-updates on or off (on|off)')
    .action(async (options) => {
      const current = packageJson.version;

      if (options.auto !== undefined) {
        const mode = String(options.auto).toLowerCase();
        if (!['on', 'off'].includes(mode)) {
          throw new AfError('--auto must be "on" or "off"', { code: 'validation_failed' });
        }
        const state = updater.writeState({ autoUpdate: mode === 'on' });
        output.emit({ auto_update: state.autoUpdate !== false, effective: updater.autoUpdateEnabled(state) });
        return;
      }

      let latest;
      try {
        latest = await updater.fetchLatestVersion();
      } catch (error) {
        throw new AfError(`Could not check the npm registry: ${error.message}`, { code: 'upstream_unavailable', cause: error });
      }
      updater.writeState({ checkedAt: Date.now(), latest });

      const method = updater.installMethod();
      const updateAvailable = updater.compareVersions(latest, current) > 0;
      const result = { current_version: current, latest_version: latest, update_available: updateAvailable, install_method: method };

      if (options.check || !updateAvailable) {
        if (!updateAvailable && !options.check) output.note(`af-cli ${current} is already the latest version.`);
        output.emit({ ...result, updated: false });
        return;
      }

      if (method !== 'npm-global') {
        const how = method === 'source'
          ? 'This af-cli runs from a source checkout; pull the latest changes there instead.'
          : 'This af-cli runs through npx, which always fetches the latest version.';
        throw new AfError(`af-cli ${latest} is available but cannot be installed automatically. ${how}`, {
          code: 'precondition_not_met',
          details: result,
          next: [{ command: MANUAL_INSTALL, why: 'Install the latest version globally from npm.' }],
        });
      }

      output.note(`Updating af-cli ${current} → ${latest}…`);
      try {
        await updater.installVersion(latest);
      } catch (error) {
        throw new AfError(`Update failed: ${error.message}`, {
          code: error.permissionDenied ? 'forbidden' : 'internal_error',
          cause: error,
          details: result,
          next: [{
            command: error.permissionDenied ? `sudo ${MANUAL_INSTALL}` : MANUAL_INSTALL,
            why: error.permissionDenied ? 'The global npm prefix is not writable by this user.' : 'Retry the install manually.',
          }],
        });
      }
      updater.writeState({ lastInstalled: latest, notifiedInstalled: latest, lastError: null });
      output.emit({ ...result, updated: true });
    });
}

module.exports = { updateCommand };
