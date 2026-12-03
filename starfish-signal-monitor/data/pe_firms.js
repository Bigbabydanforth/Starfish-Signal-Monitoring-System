// data/pe_firms.js
//
// PE firm detection list for PE Acquisition signal type.
// When a PredictLeads M&A signal has an acquirer that matches any of these
// names (case-insensitive, partial match), it is reclassified as PE Acquisition.
//
// HOW TO ADD NEW FIRMS:
// Simply add the firm name to the KNOWN_PE_FIRMS array.
// Partial matching is used — "Apollo" matches "Apollo Global Management" and
// "Apollo Capital Partners". Keep names specific enough to avoid false matches
// (e.g. "Apollo" alone would also match "Apollo" the data company — use full names).
//
// PE NAMING PATTERNS added at the bottom — these catch firms not explicitly listed
// using common PE naming conventions (e.g. "Capital Partners", "Growth Equity").

const KNOWN_PE_FIRMS = [
  // Mega-cap PE
  'Blackstone',
  'KKR',
  'Apollo Global Management',
  'Carlyle Group',
  'Warburg Pincus',
  'TPG Capital',
  'Bain Capital',
  'Advent International',
  'CVC Capital Partners',
  'Thoma Bravo',
  'Vista Equity Partners',
  'Silver Lake',
  'Francisco Partners',
  'General Atlantic',
  'Leonard Green & Partners',
  'Hellman & Friedman',
  'Welsh Carson',
  'Welsh Carson Anderson & Stowe',
  'Cerberus Capital',
  'Ares Management',

  // Growth equity and mid-market
  'Summit Partners',
  'TA Associates',
  'Insight Partners',
  'Accel-KKR',
  'Riverwood Capital',
  'FTV Capital',
  'GTCR',
  'Investcorp',
  'Audax Private Equity',
  'Audax Group',
  'American Securities',
  'New Mountain Capital',
  'Sycamore Partners',
  'Apax Partners',
  'EQT Partners',
  'PAI Partners',
  'Permira',
  'BC Partners',
  'Cinven',
  'IK Partners',
  'Nordic Capital',
  'Hg Capital',
  'JMI Equity',
  'Susquehanna Growth Equity',
  'PSG Equity',

  // Sector-specific PE common in Starfish's target industries
  'Shore Capital',
  'Varsity Healthcare Partners',
  'Consonance Capital',
  'Peloton Equity',
  'Ridgemont Equity',
  'Estancia Capital',
  'Alpine Investors',
  'Berkshire Partners',
  'Oak Hill Capital',
  'Crestview Partners',
  'Court Square Capital',

  // Brand/marketing/media-adjacent PE
  'WPP',
  'Stagwell',
  'MDC Partners',
  'Accenture',
  // Note: WPP/Stagwell/MDC are holding companies that act like PE for agencies —
  // their acquisitions create the same brand consolidation opportunity
];

// PE naming patterns — partial match against acquirer name
// These catch firms not explicitly listed above
const PE_NAMING_PATTERNS = [
  'capital partners',
  'growth equity',
  'equity partners',
  'private equity',
  'ventures capital',
  'venture partners',
  'investment partners',
  'growth partners',
  'equity fund',
  'capital management',
  'asset management',
  'holdings llc',
  'portfolio company',
  'portfolio company of',
  'backed by',
  // Patterns that almost always indicate PE structure:
  'fund i',
  'fund ii',
  'fund iii',
  'fund iv',
  'fund v',
  'fund vi',
  'fund vii',
  'fund viii',
];

/**
 * isPEFirm()
 * Returns true if the acquirer name matches a known PE firm or PE naming pattern.
 * Case-insensitive. Uses partial matching for robustness.
 * @param {string} acquirerName
 * @returns {boolean}
 */
function isPEFirm(acquirerName) {
  if (!acquirerName || typeof acquirerName !== 'string') return false;
  const lower = acquirerName.toLowerCase().trim();

  // Check known firm names (partial match — allows for variations)
  for (const firm of KNOWN_PE_FIRMS) {
    if (lower.includes(firm.toLowerCase())) return true;
  }

  // Check PE naming patterns
  for (const pattern of PE_NAMING_PATTERNS) {
    if (lower.includes(pattern)) return true;
  }

  return false;
}

/**
 * matchedPEFirm()
 * Returns the matched firm name string if a PE match is found.
 * Returns null if no match. Used for logging which firm triggered the match.
 * @param {string} acquirerName
 * @returns {string|null}
 */
function matchedPEFirm(acquirerName) {
  if (!acquirerName || typeof acquirerName !== 'string') return null;
  const lower = acquirerName.toLowerCase().trim();

  for (const firm of KNOWN_PE_FIRMS) {
    if (lower.includes(firm.toLowerCase())) return firm;
  }
  for (const pattern of PE_NAMING_PATTERNS) {
    if (lower.includes(pattern)) return pattern;
  }
  return null;
}

export { isPEFirm, matchedPEFirm, KNOWN_PE_FIRMS, PE_NAMING_PATTERNS };
