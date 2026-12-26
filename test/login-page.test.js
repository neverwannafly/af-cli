const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCallbackServer } = require('../commands/login');

async function visit(query) {
  const { server, redirectUri } = await createCallbackServer('expected');
  const result = new Promise((resolve) => server.once('oauth-result', resolve));
  try {
    const response = await fetch(`${redirectUri}?${new URLSearchParams(query)}`);
    return { status: response.status, html: await response.text(), result: await result };
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
}

test('a finished login shows a success page and hands over the code', async () => {
  const { status, html, result } = await visit({ code: 'abc', state: 'expected' });
  assert.equal(status, 200);
  assert.match(html, /You’re signed in/);
  assert.deepEqual(result, { code: 'abc' });
});

test('a cancelled login says so', async () => {
  const { status, html, result } = await visit({ error: 'access_denied', state: 'expected' });
  assert.equal(status, 400);
  assert.match(html, /Sign-in cancelled/);
  assert.match(result.error.message, /access_denied/);
});

test('a callback with the wrong state is refused and nothing from it is shown', async () => {
  const { status, html, result } = await visit({ code: '<script>x</script>', state: '<b>evil</b>' });
  assert.equal(status, 400);
  assert.match(html, /Sign-in failed/);
  assert.doesNotMatch(html, /evil|<script/);
  assert.match(result.error.message, /Invalid OAuth callback/);
});
