const crypto = require('crypto');
const fs = require('fs');

// Streams a file through SHA-256. The size is the number of bytes hashed, so
// the manifest size always matches the content the sha describes.
function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let size = 0;
    fs.createReadStream(file)
      .on('data', (chunk) => { size += chunk.length; hash.update(chunk); })
      .on('error', reject)
      .on('end', () => resolve({ sha256: hash.digest('hex'), size }));
  });
}

module.exports = { hashFile };
