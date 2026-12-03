// lib/sheetsClient.js
//
// Reads a Google Sheet through the Google Sheets API using a SERVICE ACCOUNT (read-only).
// Setup (see Prompt 54B): either an OAuth refresh token or a service account (see getAccessToken below).
// With a service account, SHARE each sheet with its client_email (Viewer is enough).
//
// IMPORTANT: the Sheets API cannot read an uploaded Excel file. A sheet whose title ends in ".xlsx"
// must first be converted: Google Sheets -> File -> "Save as Google Sheets".
//
// No packages needed beyond Node's built-in crypto. The private key is only used to sign a token
// request and is never logged.

import { createSign } from 'node:crypto';

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

function loadServiceAccount() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not set');
  let sa;
  try { sa = JSON.parse(raw); } catch (_) { throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON'); }
  if (!sa.client_email || !sa.private_key) throw new Error('Service account JSON is missing client_email or private_key');
  return sa;
}

function buildJwt(sa, nowSec = Math.floor(Date.now() / 1000)) {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim  = b64url(JSON.stringify({
    iss:   sa.client_email,
    scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
    aud:   'https://oauth2.googleapis.com/token',
    iat:   nowSec,
    exp:   nowSec + 3000,
  }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claim}`);
  return `${header}.${claim}.${b64url(signer.sign(sa.private_key))}`;
}

// Two ways to authenticate (the first one found is used):
//   A) OAuth refresh token: GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET + GOOGLE_REFRESH_TOKEN.
//      Works unattended. The GCP consent screen is confirmed "In production", so tokens do not
//      expire on a 7-day timer. Tokens can still be revoked if the Google account loses access
//      to the sheet or is deactivated — regenerate with execution/get_refresh_token.js.
//   B) Service account: GOOGLE_SERVICE_ACCOUNT_JSON. Preferred after handover — does not
//      depend on any one person's account.
export function authMethod() {
  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REFRESH_TOKEN) return 'oauth';
  if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) return 'service_account';
  return null;
}

export async function getAccessToken() {
  const method = authMethod();
  if (!method) {
    throw new Error('No Google credentials: set GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET + GOOGLE_REFRESH_TOKEN, or GOOGLE_SERVICE_ACCOUNT_JSON');
  }
  let body;
  if (method === 'oauth') {
    body = new URLSearchParams({
      grant_type:    'refresh_token',
      client_id:     process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: process.env.GOOGLE_REFRESH_TOKEN,
    });
  } else {
    body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion:  buildJwt(loadServiceAccount()),
    });
  }
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method:  'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) {
    // Never include the response body or any secret in the message.
    const hint = method === 'oauth' && (res.status === 400 || res.status === 401)
      ? ' (refresh token revoked or account lost access? Note: tokens expire after 7 days if the GCP app is still in Testing mode — switch to Production to get a permanent token. Run execution/get_refresh_token.js to regenerate)'
      : '';
    throw new Error(`Google token request failed (${method}): ${res.status}${hint}`);
  }
  return (await res.json()).access_token;
}

// Returns the sheet as an array of rows (arrays of strings). Row 0 is the header row.
// `range` example: "'as of 5.11'!A:H"   (quote tab names that contain spaces)
//
// encodeURIComponent would turn the ':' in A:H into %3A, which the Sheets API rejects.
// We only encode spaces and single quotes — ':' and '!' are A1 notation syntax and must
// stay literal in the URL path.
function encodeRange(r) {
  return r.replace(/%/g, '%25').replace(/ /g, '%20').replace(/'/g, '%27');
}

export async function readSheetValues(spreadsheetId, range) {
  const token = await getAccessToken();
  const url   = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeRange(range)}?majorDimension=ROWS`;
  const res   = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    let body = '';
    try { body = await res.text(); } catch (_) { /* ignore */ }
    const hint = res.status === 403 || res.status === 404
      ? ' (is the sheet shared with the service account email? is it a real Google Sheet, not an .xlsx?)'
      : '';
    throw new Error(`Sheets read failed: ${res.status}${hint}\nGoogle response: ${body}`);
  }
  return (await res.json()).values || [];
}

export { buildJwt, loadServiceAccount };
