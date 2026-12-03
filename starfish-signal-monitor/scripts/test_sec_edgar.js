/**
 * scripts/test_sec_edgar.js
 *
 * Standalone test for SEC EDGAR fetcher + classifier.
 * Run: node --env-file=.env scripts/test_sec_edgar.js
 *
 * Does NOT run during the pipeline — manual only.
 * fetchSECSignals() fetches AND classifies internally — signals returned are
 * already pipeline-ready. Shape: { type, company.name, raw_data.filing_type,
 * raw_data.classifier_confidence, ... }
 */

import { fetchSECSignals } from '../data/sec_edgar.js';

async function test() {
  console.log('Test 1: Fetch and classify last 3 days of filings from SEC EDGAR');
  const { signals } = await fetchSECSignals();
  console.log(`  → ${signals.length} classified signals returned`);
  if (signals.length > 0) {
    console.log('  → First signal:', signals[0]?.company?.name, signals[0]?.raw_data?.filing_type, signals[0]?.type);
  }

  console.log('\nTest 2: Classified signals have expected shape');
  console.log(`  → ${signals.length} signals`);
  signals.slice(0, 5).forEach(c =>
    console.log(`    ${c.company?.name}: ${c.type} (${c.raw_data?.classifier_confidence})`)
  );

  console.log('\nTest 3: No signal has type null');
  const hasNull = signals.some(c => !c.type);
  console.log(hasNull ? '  FAIL — null type found' : '  PASS');

  console.log('\nTest 4: S-1 filings are classified as IPO');
  const s1 = signals.filter(c => c.raw_data?.filing_type === 'S-1');
  const wrongType = s1.filter(c => c.type !== 'IPO');
  console.log(wrongType.length === 0 ? '  PASS' : `  FAIL — ${wrongType.length} S-1(s) classified incorrectly`);
}

test().catch(console.error);
