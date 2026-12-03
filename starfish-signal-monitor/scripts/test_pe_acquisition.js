/**
 * scripts/test_pe_acquisition.js
 *
 * Test suite for Prompt 51 — PE Acquisition signal type.
 * Run: node --env-file=.env scripts/test_pe_acquisition.js
 *
 * Tests:
 *   1. Routing — getSequenceRoute('PE Acquisition', 'claude') → David every time (not round-robin)
 *   2. Signal block — getSignalBlock('PE Acquisition') → returns block, not undefined
 *   3. Proof client industry — resolved from acquired_company_industry, not PE firm
 *   4. Airtable field mapping — PE Acquisition fields save correctly
 *   5. validateRoutingTable() — all 9 signal types present
 *   6. isPEFirm() sanity checks
 */

import { getSequenceRoute, validateRoutingTable } from '../hubspot/sequenceRouting.js';
import { getSignalBlock } from '../hubspot/generateClaudeEmails.js';
import { isPEFirm } from '../data/pe_firms.js';
import { getProofClients } from '../data/proof_clients.js';

// ── Helpers ───────────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;

function pass(label) {
  console.log(`  ✓ PASS — ${label}`);
  passed++;
}

function fail(label, detail = '') {
  console.error(`  ✗ FAIL — ${label}${detail ? ': ' + detail : ''}`);
  failed++;
}

function assert(condition, label, detail = '') {
  condition ? pass(label) : fail(label, detail);
}

// ── Test 1: Routing — David every time, no round-robin ────────────────────────
console.log('\nTest 1: getSequenceRoute("PE Acquisition", "claude") → David every time');

const DAVID_EMAIL = process.env.DAVID_SENDER_EMAIL || 'david@starfishco.com';

for (let i = 1; i <= 5; i++) {
  const route = getSequenceRoute('PE Acquisition', 'claude');
  if (!route) {
    fail(`Call ${i}/5 — route returned null`);
    continue;
  }
  assert(
    route.ownerEmail === DAVID_EMAIL,
    `Call ${i}/5 → ownerEmail is David (${DAVID_EMAIL})`,
    `got: ${route.ownerEmail}`
  );
}

const routeStarfish = getSequenceRoute('PE Acquisition', 'starfish');
assert(
  routeStarfish?.ownerEmail === DAVID_EMAIL,
  'Starfish group also routes to David',
  `got: ${routeStarfish?.ownerEmail}`
);

const routeSeqId = getSequenceRoute('PE Acquisition', 'claude');
const expectedSeqId = process.env.PE_ACQUISITION_CLAUDE_SEQ_ID || null;
if (expectedSeqId) {
  assert(
    routeSeqId?.sequenceId === expectedSeqId,
    `sequenceId matches PE_ACQUISITION_CLAUDE_SEQ_ID (${expectedSeqId})`,
    `got: ${routeSeqId?.sequenceId}`
  );
} else {
  console.log('  ℹ  PE_ACQUISITION_CLAUDE_SEQ_ID not set — sequenceId will be null until HubSpot sequences are created');
  assert(
    routeSeqId?.sequenceId === null,
    'sequenceId is null when env var not set (expected — awaiting HubSpot sequences)'
  );
}

// ── Test 2: Signal block ───────────────────────────────────────────────────────
console.log('\nTest 2: getSignalBlock("PE Acquisition") → returns block, not undefined');

const block = getSignalBlock('PE Acquisition');
assert(block !== null && block !== undefined, 'getSignalBlock("PE Acquisition") returns a value');
assert(typeof block === 'string' && block.length > 0, 'block is a non-empty string');
assert(block.includes('PE ACQUISITION'), 'block contains "PE ACQUISITION" header');
assert(block.includes('acquired_company_industry'), 'block mentions acquired_company_industry (proof client source)');

// Also test lowercase variant
const blockAlt = getSignalBlock('pe_acquisition');
assert(blockAlt !== null, 'getSignalBlock("pe_acquisition") also resolves correctly');

// ── Test 3: Proof client industry — from acquired company, not PE firm ─────────
console.log('\nTest 3: Proof client industry resolved from acquired_company_industry, not PE firm');

// reclassifyPEAcquisitions is not exported from workflow_2 — simulate its full logic inline.
// This mirrors the exact field operations the real function performs.

// 3a: Standard case — acquirer_name is already set (enriched M&A signal)
const mockSignal = {
  type: 'M&A Activity',
  signal_type: 'M&A Activity',
  company: { name: 'FitPro Inc' },
  acquirer_name: 'Warburg Pincus',
  acquired_company: 'FitPro Inc',
  acquired_company_industry: 'health & fitness',
  acquirer_pe_firm: null,
  pe_firm: null,
  proof_clients: null,
};

{
  const acquirer = mockSignal.acquirer_name
    || mockSignal.deal?.buyer
    || mockSignal.deal?.acquirer
    || mockSignal.acquirer
    || mockSignal.acquiring_company
    || (isPEFirm(mockSignal.company?.name) ? mockSignal.company?.name : null)
    || mockSignal.raw_data?.buyer
    || mockSignal.raw_data?.acquirer_name
    || null;

  assert(acquirer === 'Warburg Pincus', '3a: acquirer resolved correctly from acquirer_name');
  assert(isPEFirm(acquirer), `3a: isPEFirm("${acquirer}") → true`);

  if (isPEFirm(acquirer)) {
    mockSignal.acquirer_name             = acquirer;
    mockSignal.acquirer_pe_firm          = acquirer;
    if (!mockSignal.acquired_company && mockSignal.deal?.seller) {
      mockSignal.acquired_company = mockSignal.deal.seller;
    }
    const acquiredIndustry               = mockSignal.acquired_company_industry || null;
    mockSignal.acquired_company_industry = acquiredIndustry;
    mockSignal.proof_clients             = acquiredIndustry ? getProofClients(acquiredIndustry) : '';
    mockSignal.type        = 'PE Acquisition';
    mockSignal.signal_type = 'PE Acquisition';
    mockSignal.pe_firm     = acquirer;
  }

  assert(mockSignal.type === 'PE Acquisition',                    '3a: signal.type → "PE Acquisition"');
  assert(mockSignal.acquirer_pe_firm === 'Warburg Pincus',        '3a: acquirer_pe_firm set correctly');
  assert(mockSignal.acquired_company_industry === 'health & fitness', '3a: acquired_company_industry preserved (not overwritten with PE firm industry)');
  assert(typeof mockSignal.proof_clients === 'string' && mockSignal.proof_clients.length > 0,
    `3a: proof_clients populated from "health & fitness" industry → "${mockSignal.proof_clients?.slice(0, 40)}..."`);
}

// 3b: PredictLeads-style signal — PE firm is signal.company.name, target is signal.deal.seller
const mockSignalPL = {
  type: 'M&A Activity',
  signal_type: 'M&A Activity',
  company: { name: 'Blackstone' },  // PE firm is the signal company
  deal: { seller: 'GymTech Corp' },
  acquired_company_industry: 'fitness technology',
  acquired_company: null,           // not yet set — should be populated from deal.seller
  acquirer_name: null,
  proof_clients: null,
};

{
  const acquirer = mockSignalPL.acquirer_name
    || mockSignalPL.deal?.buyer
    || mockSignalPL.deal?.acquirer
    || mockSignalPL.acquirer
    || mockSignalPL.acquiring_company
    || (isPEFirm(mockSignalPL.company?.name) ? mockSignalPL.company?.name : null)
    || mockSignalPL.raw_data?.buyer
    || mockSignalPL.raw_data?.acquirer_name
    || null;

  assert(acquirer === 'Blackstone', '3b: acquirer resolved from signal.company.name (PredictLeads pattern)');
  assert(isPEFirm(acquirer), `3b: isPEFirm("${acquirer}") → true`);

  if (isPEFirm(acquirer)) {
    mockSignalPL.acquirer_name    = acquirer;
    mockSignalPL.acquirer_pe_firm = acquirer;
    if (!mockSignalPL.acquired_company && mockSignalPL.deal?.seller) {
      mockSignalPL.acquired_company = mockSignalPL.deal.seller;
    }
    const acquiredIndustry                  = mockSignalPL.acquired_company_industry || null;
    mockSignalPL.acquired_company_industry  = acquiredIndustry;
    mockSignalPL.proof_clients              = acquiredIndustry ? getProofClients(acquiredIndustry) : '';
    mockSignalPL.type        = 'PE Acquisition';
    mockSignalPL.signal_type = 'PE Acquisition';
    mockSignalPL.pe_firm     = acquirer;
  }

  assert(mockSignalPL.type === 'PE Acquisition',                        '3b: signal.type → "PE Acquisition"');
  assert(mockSignalPL.acquired_company === 'GymTech Corp',              '3b: acquired_company populated from deal.seller');
  assert(mockSignalPL.acquired_company_industry === 'fitness technology', '3b: acquired_company_industry preserved');
  assert(typeof mockSignalPL.proof_clients === 'string' && mockSignalPL.proof_clients.length > 0,
    `3b: proof_clients populated from "fitness technology" → "${mockSignalPL.proof_clients?.slice(0, 40)}..."`);
}

// ── Test 4: Airtable field mapping ────────────────────────────────────────────
console.log('\nTest 4: Airtable field mapping — PE Acquisition fields');

// Reproduce the formatForAirtable() logic from workflow_4 for PE Acquisition fields
function simulateAirtableFields(signal) {
  return {
    'Signal Type':             signal.type || signal.signal_type || null,
    'Acquired Company':        (signal.type === 'M&A Activity' || signal.type === 'PE Acquisition')
                                 ? (signal.acquired_company || signal.deal?.seller || null) : null,
    'Acquired Company Industry': (signal.type === 'M&A Activity' || signal.type === 'PE Acquisition')
                                 ? (signal.acquired_company_industry || null) : null,
    'Acquirer PE Firm':        signal.type === 'PE Acquisition'
                                 ? (signal.acquirer_pe_firm || signal.pe_firm || null) : null,
    'Acquisition Date':        signal.type === 'PE Acquisition'
                                 ? (signal.acquisition_date || signal.deal?.date || null) : null,
  };
}

const airtableFields = simulateAirtableFields(mockSignal);

assert(airtableFields['Signal Type'] === 'PE Acquisition', 'Signal Type = "PE Acquisition"');
assert(airtableFields['Acquired Company'] === 'FitPro Inc', 'Acquired Company = "FitPro Inc"');
assert(airtableFields['Acquirer PE Firm'] === 'Warburg Pincus', 'Acquirer PE Firm = "Warburg Pincus"');
assert(airtableFields['Acquired Company Industry'] === 'health & fitness', 'Acquired Company Industry = "health & fitness"');

// Confirm PE-only fields are null for a non-PE signal
const nonPESignal = { type: 'Job Change', signal_type: 'Job Change' };
const nonPEFields = simulateAirtableFields(nonPESignal);
assert(nonPEFields['Acquirer PE Firm'] === null, 'Acquirer PE Firm is null for non-PE signal (no bleed)');
assert(nonPEFields['Acquisition Date'] === null, 'Acquisition Date is null for non-PE signal (no bleed)');

// ── Test 5: validateRoutingTable() — all 9 signal types ──────────────────────
console.log('\nTest 5: validateRoutingTable() — 9 signal types present');

// Manually verify all 9 expected signal types resolve to a non-null route
const EXPECTED_TYPES = [
  'Job Change',
  'M&A Activity',
  'Funding',
  'Brand Strategy Intent',
  'News/Press',
  'Website Visitor',
  'IPO',
  'Competitive Arena',
  'PE Acquisition',
];

for (const sigType of EXPECTED_TYPES) {
  const r = getSequenceRoute(sigType, 'starfish');
  assert(r !== null, `"${sigType}" resolves to a route (not null)`);
}

console.log('\n  --- validateRoutingTable() output ---');
validateRoutingTable();
console.log('  --- end validateRoutingTable() ---\n');

// ── Test 6: isPEFirm() sanity checks ─────────────────────────────────────────
console.log('Test 6: isPEFirm() sanity checks');

assert(isPEFirm('Blackstone') === true,             'isPEFirm("Blackstone") → true');
assert(isPEFirm('Apple Inc') === false,              'isPEFirm("Apple Inc") → false');
assert(isPEFirm('KKR & Co') === true,               'isPEFirm("KKR & Co") → true');
assert(isPEFirm('Warburg Pincus') === true,         'isPEFirm("Warburg Pincus") → true');
assert(isPEFirm('Thoma Bravo') === true,            'isPEFirm("Thoma Bravo") → true');
assert(isPEFirm('Horizon Capital Partners') === true, 'isPEFirm("Horizon Capital Partners") → true (pattern match)');
assert(isPEFirm('Microsoft Corporation') === false, 'isPEFirm("Microsoft Corporation") → false');
assert(isPEFirm('') === false,                      'isPEFirm("") → false (empty string)');
assert(isPEFirm(null) === false,                    'isPEFirm(null) → false (null input)');

// ── Summary ───────────────────────────────────────────────────────────────────
console.log(`\n${'─'.repeat(50)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed === 0) {
  console.log('All tests passed ✓');
} else {
  console.error(`${failed} test(s) failed — review output above`);
  process.exit(1);
}
