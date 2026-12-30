const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');

const { openInstanceSession } = require('./instance_session');

// Behaves like Agent Zero's Web UI: a login page, a CSRF token, then JSON calls.
async function withAgentZero(login, run) {
  const seen = [];
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const signedIn = !login || String(request.headers.cookie).includes('session=in');
    if (request.url === '/login') {
      const ok = new URLSearchParams(body).get('password') === login;
      response.writeHead(ok ? 302 : 200, ok ? { Location: '/', 'Set-Cookie': 'session=in; Path=/; HttpOnly' } : {});
      return response.end();
    }
    if (!signedIn) {
      response.writeHead(302, { Location: '/login?next=/' });
      return response.end();
    }
    if (request.url === '/api/csrf_token') {
      response.writeHead(200, { 'Set-Cookie': 'csrf_token_x=abc; Path=/' });
      return response.end(JSON.stringify({ ok: true, token: 'abc' }));
    }
    seen.push({ url: request.url, csrf: request.headers['x-csrf-token'], cookie: request.headers.cookie, body: JSON.parse(body) });
    return response.end(JSON.stringify({ message: 'hi' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/`;
    return await run((credentials) => ({ kind: 'local', containerId: 'abcdef', label: 'Worker', url, credentials: async () => credentials }), seen);
  } finally {
    server.close();
  }
}

test('an Instance session signs in with the saved login only when asked', async () => {
  await withAgentZero('pw', async (target, seen) => {
    const session = await openInstanceSession(target({ username: 'a', password: 'pw' }));
    assert.equal((await session.post('/api/message', { text: 'x' })).responseJson.message, 'hi');
    assert.equal(seen[0].csrf, 'abc');
    assert.match(seen[0].cookie, /session=in/);
    assert.match(seen[0].cookie, /csrf_token_x=abc/);

    await assert.rejects(openInstanceSession(target(null)), /Worker asks for a sign-in\. Open it, sign in and save/);
    await assert.rejects(openInstanceSession(target({ username: 'a', password: 'no' })), /Worker did not accept its saved login/);
  });
  await withAgentZero('', async (target) => {
    const open = target(null);
    open.credentials = () => assert.fail('no login was asked for');
    await openInstanceSession(open);
  });
  await assert.rejects(openInstanceSession({ label: 'Worker', url: '' }), /Worker is not running/);
});
