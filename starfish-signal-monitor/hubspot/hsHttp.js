// hubspot/hsHttp.js
//
// One small HubSpot HTTP helper used by the gate (hubspot/enrollmentGate.js) and the
// monitor (scripts/gate_monitor.js). Retries 429 and 5xx with exponential backoff and
// honours the Retry-After header.
//
// [VERIFIED D10] TOKEN_ENV_NAME is set to 'HUBSPOT_PRIVATE_APP_TOKEN' — confirmed from
// enrollmentQueue.js line 41 and enrollInSequence.js line 19.
//
// Security: the token is read from env at call time and only ever sent in the
// Authorization header. It is never logged and never put in an error message.

try { const { default: d } = await import('dotenv'); d.config(); } catch (_) { /* dotenv is optional; Railway injects env directly */ }

export const TOKEN_ENV_NAME = 'HUBSPOT_PRIVATE_APP_TOKEN'; // [VERIFIED D10]

function getToken() {
  return process.env[TOKEN_ENV_NAME];
}

function backoffBaseMs() {
  const n = parseInt(process.env.HS_BACKOFF_BASE_MS || '1000', 10);
  return Number.isFinite(n) && n >= 0 ? n : 1000;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// hsRequest(method, url, body?, { retries? })
// Returns the parsed JSON body (or {} for 204). Throws on any non-retryable error or
// when retries are exhausted.
export async function hsRequest(method, url, body, opts = {}) {
  const retries = Number.isInteger(opts.retries) ? opts.retries : 5;
  const token = getToken();
  if (!token) {
    throw new Error(`HubSpot token env var ${TOKEN_ENV_NAME} is not set (check D10 from the 53A audit)`);
  }

  const headers = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    if (res.ok) {
      return res.status === 204 ? {} : res.json();
    }

    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt < retries) {
      const retryAfterSec = Number(res.headers && res.headers.get ? res.headers.get('retry-after') : NaN);
      const base = backoffBaseMs();
      const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? retryAfterSec * 1000
        : Math.pow(2, attempt) * base + Math.random() * (base / 2);
      console.warn(`[HubSpot] ${res.status} on ${method} — retry ${attempt + 1}/${retries} in ${Math.round(waitMs)}ms`);
      await sleep(waitMs);
      continue;
    }

    const text = await res.text();
    throw new Error(`HubSpot ${method} ${url} → ${res.status}: ${text}`);
  }
}
