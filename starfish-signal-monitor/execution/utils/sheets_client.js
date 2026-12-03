import 'dotenv/config';
import { google } from 'googleapis';

// ── Auth ──────────────────────────────────────────────────────────────────────
// Uses OAuth 2.0 with a refresh token — no service account key needed.
// Requires: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN

function getAuth() {
  const clientId     = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const refreshToken = process.env.GOOGLE_REFRESH_TOKEN;

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error('GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REFRESH_TOKEN must be set in .env');
  }

  const auth = new google.auth.OAuth2(clientId, clientSecret);
  auth.setCredentials({ refresh_token: refreshToken });
  return auth;
}

// ── Sheet layout ──────────────────────────────────────────────────────────────
// Headers are pre-built in the sheet at row 4 by the client.
// Data rows start at row 5. We never touch rows 1–4.
//
// Column order (matches client's sheet exactly, left to right):
// Company Name | Signal Details | Signal Type | Contact Info | Company Revenue |
// Company Funding Stage | Industry | Date Detected | Priority | Brief |
// Contact Approach | Source URL | Status | Created At | Last Modified

const DATA_START_ROW = 5;
const SHEET_NAME     = 'Signals';

// ── Format one Airtable record → one Sheet row ────────────────────────────────
function recordToRow(record) {
  const f = record.fields;
  const rawRevenue = Number(f['Company Revenue']);
  const revenue = f['Company Revenue'] && !isNaN(rawRevenue)
    ? `$${rawRevenue.toLocaleString()}`
    : '';

  return [
    f['Company Name']          || '',
    f['Signal Details']        || '',
    f['Signal Type']           || '',
    f['Contact Info']          || '',
    revenue,
    f['Company Funding Stage'] || '',
    f['Industry']              || '',
    f['Date Detected']         || '',
    f['Priority']              || '',
    f['Brief']                 || '',
    f['Contact Approach']      || '',
    f['Source URL']            || '',
    f['Status']                || 'New',
    f['Created At']            || '',
    f['Last Modified']         || ''
  ];
}

// ── Append rows to the sheet (used by daily pipeline) ────────────────────────
// Reads column A to find the true last populated row, then writes starting
// from the next row. This avoids the Google Sheets append API inserting rows
// in the middle of the sheet when empty rows exist below the data.
// Never touches the dashboard header rows (1–4).
async function appendRows(records) {
  if (!process.env.GOOGLE_SHEET_ID) {
    throw new Error('GOOGLE_SHEET_ID must be set in .env');
  }

  const auth    = getAuth();
  const sheets  = google.sheets({ version: 'v4', auth });
  const sheetId = process.env.GOOGLE_SHEET_ID;
  const rows    = records.map(rec => recordToRow(rec));

  // Find the true last populated row by reading columns A–D.
  // Using multiple columns guards against rows where Company Name (col A) was
  // manually blanked — checking any cell in A–D ensures we don't miscalculate
  // the last row and overwrite real data below a blank company-name cell.
  // Minimum is DATA_START_ROW so we never overwrite the header rows (1–4).
  let scanResult;
  try {
    scanResult = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetId,
      range:         `${SHEET_NAME}!A:D`,
    });
  } catch (err) {
    if (err.message?.includes('Unable to parse range') || err.code === 400) {
      throw new Error(
        `Google Sheets tab "${SHEET_NAME}" not found. ` +
        `Check that the sheet tab is named exactly "${SHEET_NAME}" (case-sensitive). ` +
        `Original error: ${err.message}`
      );
    }
    throw err;
  }
  const scanRows    = scanResult.data.values || [];
  const lastDataRow = Math.max(
    DATA_START_ROW - 1,
    scanRows.reduce((max, row, idx) => (row.some(cell => cell) ? idx + 1 : max), 0)
  );
  const nextRow = lastDataRow + 1;

  await sheets.spreadsheets.values.update({
    spreadsheetId:    sheetId,
    range:            `${SHEET_NAME}!A${nextRow}`,
    valueInputOption: 'USER_ENTERED',
    requestBody:      { values: rows }
  });

  console.log(`[Sheets] Appended ${rows.length} rows starting at row ${nextRow}`);
  return rows.length;
}

// ── Clear data rows and rewrite (used by backfill) ────────────────────────────
// Clears only rows 5 and below — never touches the dashboard layout (rows 1–4).
async function rewriteAllRows(records) {
  if (!process.env.GOOGLE_SHEET_ID) {
    throw new Error('GOOGLE_SHEET_ID must be set in .env');
  }

  const auth    = getAuth();
  const sheets  = google.sheets({ version: 'v4', auth });
  const sheetId = process.env.GOOGLE_SHEET_ID;

  // Clear data area only (rows 5+) — dashboard rows 1–4 are untouched
  await sheets.spreadsheets.values.clear({
    spreadsheetId: sheetId,
    range:         `${SHEET_NAME}!A${DATA_START_ROW}:Z10000`
  });

  const rows = records.map(rec => recordToRow(rec));

  await sheets.spreadsheets.values.update({
    spreadsheetId:    sheetId,
    range:            `${SHEET_NAME}!A${DATA_START_ROW}`,
    valueInputOption: 'USER_ENTERED',
    requestBody:      { values: rows }
  });

  return records.length;
}

export { appendRows, rewriteAllRows, getAuth, google };
