const { webUiLoginRequestForTarget } = require('./instance_tabs');

function sessionError(message, code) {
  return Object.assign(new Error(message), { code });
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeAgentZeroBaseUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let url;
  try {
    url = new URL(raw);
  } catch {
    return '';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (url.username || url.password || !url.hostname) return '';
  url.pathname = url.pathname || '/';
  url.search = '';
  url.hash = '';
  return url.href;
}

// One signed-in conversation with an Instance's Web UI API. A saved Launcher login
// is used only when the Instance asks for one, and only where tabs may use it too.
async function openInstanceSession(target) {
  const label = target.label || 'This Instance';
  const base = normalizeAgentZeroBaseUrl(target.url);
  if (!base) throw sessionError(`${label} is not running. Start it first.`, 'INSTANCE_UNAVAILABLE');
  const { origin } = new URL(base);
  const cookies = new Map();

  const request = async (url, init = {}, timeoutMs = 8000) => {
    const response = await fetch(url, {
      ...init,
      headers: {
        Origin: origin,
        Referer: `${origin}/`,
        ...(cookies.size ? { Cookie: [...cookies.values()].join('; ') } : {}),
        ...init.headers
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';')[0].trim();
      cookies.set(pair.split('=')[0], pair);
    }
    return response;
  };
  const wantsLogin = (response) => response.status >= 300 && response.status < 400 &&
    /\/login(?:[?#]|$)/u.test(response.headers.get('location') || '');

  const csrfUrl = new URL('/api/csrf_token', base).href;
  let response;
  try {
    response = await request(csrfUrl);
    if (wantsLogin(response)) {
      const login = webUiLoginRequestForTarget({ ...target, url: base }, await target.credentials());
      if (!login) {
        throw sessionError(`${label} asks for a sign-in. Open it, sign in and save the credentials, then try again.`, 'INSTANCE_SIGN_IN_REQUIRED');
      }
      const signedIn = await request(login.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: login.body
      });
      if (signedIn.status < 300 || signedIn.status >= 400 || wantsLogin(signedIn)) {
        throw sessionError(`${label} did not accept its saved login.`, 'INSTANCE_SIGN_IN_FAILED');
      }
      response = await request(csrfUrl);
    }
  } catch (error) {
    if (String(error?.code || '').startsWith('INSTANCE_')) throw error;
    if (/CERT|SELF_SIGNED|UNABLE_TO/u.test(String(error?.cause?.code || ''))) {
      throw sessionError(`${label} has a certificate this computer does not trust.`, 'INSTANCE_CERTIFICATE_UNTRUSTED');
    }
    throw sessionError(`${label} is not responding.`, 'INSTANCE_UNAVAILABLE');
  }
  const csrf = await response.json().catch(() => null);
  const token = csrf?.ok === true && typeof csrf.token === 'string' ? csrf.token : '';
  if (!token && /not allowed/iu.test(csrf?.error || '')) {
    throw sessionError(`${label} has no login and does not accept this address. Set a login there first.`, 'INSTANCE_ORIGIN_REFUSED');
  }
  if (!token) throw sessionError(`${label} is not responding.`, 'INSTANCE_UNAVAILABLE');

  return {
    label,
    async post(apiPath, payload = {}, timeoutMs = 8000) {
      const target = new URL(apiPath, base);
      if (target.origin !== new URL(base).origin) throw sessionError(`${label} can only be asked at its own address.`, 'INSTANCE_ADDRESS_REFUSED');
      const started = Date.now();
      const result = await request(target.href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
        body: JSON.stringify(payload)
      }, timeoutMs);
      const responseText = await result.text();
      let responseJson = null;
      try {
        const parsed = JSON.parse(responseText);
        if (isPlainObject(parsed)) responseJson = parsed;
      } catch {
        // A non-JSON error body is still useful as responseText.
      }
      return {
        ok: result.ok,
        statusCode: result.status,
        elapsedMs: Date.now() - started,
        responseText,
        responseJson,
        error: result.ok ? '' : responseText || `HTTP ${result.status}`
      };
    }
  };
}

module.exports = { normalizeAgentZeroBaseUrl, openInstanceSession };
