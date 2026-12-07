// Worker thread for lib/static-site.js: hashes one file per message with
// SHA-256 and reports { id, sha256, size } (or { id, error }).
const { parentPort } = require('worker_threads');
const { hashFile } = require('./static-site-hash');

parentPort.on('message', async ({ id, file }) => {
  try {
    parentPort.postMessage({ id, ...(await hashFile(file)) });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
  }
});
