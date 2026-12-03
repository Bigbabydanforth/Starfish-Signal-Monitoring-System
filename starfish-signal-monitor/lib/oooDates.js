// lib/oooDates.js — pure date helpers for the out-of-office work. No network, no packages.
//
//   parseSheetDate(raw)                       reads the "Return Date" column typed by a person
//   withReturnDates(records)                  adds returnDateMs / returnDateInvalid to sheet records
//   dropNewest(records, n)                    drops the n bottom-most rows (the newest OOO contacts)
//   toMs(v)                                   HubSpot date value (ISO string or ms) -> ms, or null
//
// Rule for everything here: when a date is ambiguous or unclear, report it. Never guess.
// All dates are UTC midnight milliseconds.

const DAY_MS = 24 * 60 * 60 * 1000;

const MONTHS = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3, may: 4,
  jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8, september: 8,
  oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};
const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';

// A real calendar date or null (rejects 2/30, month 24, and so on).
function utc(y, m, d) {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  const t = Date.UTC(y, m, d);
  const dt = new Date(t);
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m && dt.getUTCDate() === d ? t : null;
}

const iso = (ms) => new Date(ms).toISOString().slice(0, 10);

function toMs(v) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).trim();
  if (/^\d{10,}$/.test(s)) return Number(s);
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

// ---------- the sheet column ----------
// Accepted: M/D/YYYY (US order), M/D/YY, YYYY-MM-DD, "Nov 24, 2026", "24 November 2026".
// 24/11/2026 (day first) is INVALID on purpose: it is reported, never guessed.
// Returns { blank: true } | { invalid: true } | { ms }.
function parseSheetDate(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return { blank: true, ms: null };
  let m;
  let t = null;
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) {
    t = utc(+m[1], +m[2] - 1, +m[3]);
  } else if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/))) {
    let y = +m[3]; if (y < 100) y += 2000;
    t = utc(y, +m[1] - 1, +m[2]);
  } else if ((m = s.match(new RegExp(`^${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})$`, 'i')))) {
    t = utc(+m[3], MONTHS[m[1].toLowerCase()], +m[2]);
  } else if ((m = s.match(new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH_RE}\\.?,?\\s+(\\d{4})$`, 'i')))) {
    t = utc(+m[3], MONTHS[m[2].toLowerCase()], +m[1]);
  }
  return t === null ? { invalid: true, ms: null } : { ms: t };
}

function withReturnDates(records) {
  return records.map((r) => {
    const p = parseSheetDate(r.returnDateRaw);
    return { ...r, returnDateMs: p.ms == null ? null : p.ms, returnDateInvalid: !!p.invalid };
  });
}

// Newest contacts are at the BOTTOM of the sheet. Drops the n rows with the highest row numbers.
function dropNewest(records, n) {
  const k = Number.isInteger(n) && n > 0 ? n : 0;
  if (k === 0) return { kept: records.slice(), dropped: [] };
  const byRowDesc = records.slice().sort((a, b) => b.rowNumber - a.rowNumber);
  const droppedSet = new Set(byRowDesc.slice(0, k));
  return { kept: records.filter((r) => !droppedSet.has(r)), dropped: records.filter((r) => droppedSet.has(r)) };
}

export { parseSheetDate, withReturnDates, dropNewest, toMs, iso, DAY_MS };
