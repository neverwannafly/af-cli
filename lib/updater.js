const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const packageJson = require('../package.json');

const PACKAGE_NAME = packageJson.name;
const PACKAGE_ROOT = path.resolve(__dirname, '..');
const STATE_PATH = path.join(os.homedir(), '.config', 'api-frenzy', 'update.json');
const LOG_PATH = path.join(os.homedir(), '.config', 'api-frenzy', 'update.log');
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const LOCK_TTL_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;

function registryUrl(env = process.env) {
  return env.AF_UPDATE_REGISTRY_URL || `https://registry.npmjs.org/${PACKAGE_NAME.replace('/', '%2f')}/latest`;
}

function parseVersion(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(version || '').trim());
  if (!match) return null;
  return { parts: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] || null };
}

// Returns >0 when a is newer than b, <0 when older, 0 when equal or unparseable.
function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;
  for (let index = 0; index < 3; index += 1) {
    if (left.parts[index] !== right.parts[index]) return left.parts[index] - right.parts[index];
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre < right.pre ? -1 : 1;
}

// Only a real global npm install can be replaced with `npm install -g`. A source checkout
// (including `npm link`, whose real path is the repo) or an npx cache must never be touched.
function installMethod(root = PACKAGE_ROOT) {
  let real = root;
  try { real = fs.realpathSync(root); } catch { /* keep the unresolved path */ }
  const segment = `${path.sep}node_modules${path.sep}${PACKAGE_NAME.split('/').join(path.sep)}`;
  if (!real.endsWith(segment)) return 'source';
  if (real.includes(`${path.sep}_npx${path.sep}`)) return 'npx';
  return 'npm-global';
}

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) || {}; } catch { return {}; }
}

function writeState(updates) {
  const next = { ...readState(), ...updates };
  try {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true, mode: 0o700 });
    fs.writeFileSync(STATE_PATH, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  } catch { /* update bookkeeping must never break a command */ }
  return next;
}

function autoUpdateEnabled(state = readState(), env = process.env) {
  if (env.AF_NO_UPDATE === '1' || env.AF_DISABLE_AUTO_UPDATE === '1' || env.NO_UPDATE_NOTIFIER) return false;
  if (env.CI) return false;
  return state.autoUpdate !== false;
}

async function fetchLatestVersion({ timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const response = await fetch(registryUrl(), {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`npm registry responded ${response.status}`);
  const body = await response.json();
  if (!parseVersion(body?.version)) throw new Error('npm registry returned no version');
  return body.version;
}

function npmCommand() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

function installArgs(version) {
  return ['install', '-g', `${PACKAGE_NAME}@${version}`, '--no-fund', '--no-audit'];
}

// Foreground install used by `af-cli update`. npm output goes to stderr so stdout stays a single document.
function installVersion(version) {
  return new Promise((resolve, reject) => {
    const child = spawn(npmCommand(), installArgs(version), {
      stdio: ['ignore', 2, 'pipe'],
      shell: process.platform === 'win32',
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; process.stderr.write(chunk); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else {
        const error = new Error(`npm install exited with code ${code}`);
        error.permissionDenied = /EACCES|EPERM/.test(stderr);
        reject(error);
      }
    });
  });
}

// Called on every CLI start. Never throws and never blocks: the check and the install
// run in a detached worker, so a new version takes effect on the next invocation.
function maybeAutoUpdate({ argv = process.argv.slice(2), notify = () => {} } = {}) {
  try {
    if (argv[0] === 'update' || argv.includes('--help') || argv.includes('-h')) return;
    if (installMethod() !== 'npm-global') return;
    const state = readState();
    if (!autoUpdateEnabled(state)) return;

    const current = packageJson.version;
    if (state.lastInstalled && state.lastInstalled === current && state.notifiedInstalled !== current) {
      writeState({ notifiedInstalled: current });
      notify(`af-cli was auto-updated to ${current}.`);
    } else if (state.lastError && state.latest && compareVersions(state.latest, current) > 0) {
      notify(`af-cli ${state.latest} is available (current ${current}); auto-update failed. Run: af-cli update`);
    }

    const now = Date.now();
    const checkedRecently = state.checkedAt && now - state.checkedAt < CHECK_INTERVAL_MS;
    const locked = state.workerStartedAt && now - state.workerStartedAt < LOCK_TTL_MS;
    if (checkedRecently || locked) return;

    writeState({ workerStartedAt: now });
    const child = spawn(process.execPath, [__filename, '--worker'], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, AF_UPDATE_CURRENT_VERSION: current },
    });
    child.unref();
  } catch { /* auto-update is best effort */ }
}

async function runWorker() {
  const current = process.env.AF_UPDATE_CURRENT_VERSION || packageJson.version;
  let log;
  try {
    fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true, mode: 0o700 });
    log = fs.openSync(LOG_PATH, 'w', 0o600);
  } catch { log = 'ignore'; }
  try {
    const latest = await fetchLatestVersion({ timeoutMs: 15000 });
    writeState({ checkedAt: Date.now(), latest });
    if (compareVersions(latest, current) <= 0) {
      writeState({ workerStartedAt: null, lastError: null });
      return;
    }
    const code = await new Promise((resolve) => {
      const child = spawn(npmCommand(), installArgs(latest), {
        stdio: ['ignore', log, log],
        shell: process.platform === 'win32',
      });
      child.on('error', () => resolve(-1));
      child.on('close', resolve);
    });
    if (code === 0) writeState({ workerStartedAt: null, lastInstalled: latest, lastError: null });
    else writeState({ workerStartedAt: null, lastError: `npm install exited with code ${code} (see ${LOG_PATH})` });
  } catch (error) {
    writeState({ workerStartedAt: null, checkedAt: Date.now(), lastError: error.message });
  }
}

if (require.main === module && process.argv[2] === '--worker') {
  runWorker();
}

module.exports = {
  PACKAGE_NAME,
  STATE_PATH,
  LOG_PATH,
  compareVersions,
  parseVersion,
  installMethod,
  readState,
  writeState,
  autoUpdateEnabled,
  fetchLatestVersion,
  installVersion,
  maybeAutoUpdate,
};
