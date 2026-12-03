// scripts/backfill_pe.js
//
// ONE-TIME retroactive reclassification of existing M&A signals in Airtable
// that should have been tagged as PE Acquisition.
//
// This script:
// 1. Fetches all existing Airtable records with Signal Type = 'M&A Activity'
// 2. For each record, checks if the Signal Details or Company Name indicates PE
// 3. If a PE firm is detected: updates Signal Type to 'PE Acquisition' and adds a note
// 4. Logs all changed records
//
// USAGE:
//   node --env-file=.env scripts/backfill_pe.js --dry-run   ← no writes
//   node --env-file=.env scripts/backfill_pe.js             ← applies reclassification

import 'dotenv/config';
import Airtable from 'airtable';
import { matchedPEFirm } from '../data/pe_firms.js';

const isDryRun = process.argv.includes('--dry-run');

if (!process.env.AIRTABLE_API_KEY || !process.env.AIRTABLE_BASE_ID) {
  console.error('Missing Airtable env vars');
  process.exit(1);
}

const base = new Airtable({ apiKey: process.env.AIRTABLE_API_KEY })
  .base(process.env.AIRTABLE_BASE_ID);

async function backfillPE() {
  console.log(`\n${'─'.repeat(60)}`);
  console.log(`PE ACQUISITION BACKFILL (reclassification of existing M&A records)`);
  console.log(`Mode: ${isDryRun ? 'DRY RUN' : 'LIVE'}`);
  console.log(`${'─'.repeat(60)}\n`);

  let records;
  try {
    records = await base('Signals')
      .select({ filterByFormula: `{Signal Type} = 'M&A Activity'` })
      .all();
  } catch (err) {
    console.error(`Failed to fetch records: ${err.message}`);
    process.exit(1);
  }

  console.log(`Found ${records.length} M&A Activity records to check\n`);

  let reclassified = 0;
  let skipped      = 0;
  let errors       = 0;

  for (const record of records) {
    const companyName   = record.get('Company Name')   || '';
    const signalDetails = record.get('Signal Details') || '';
    const contactInfo   = record.get('Contact Info')   || '';

    // Search for PE firm name in all text fields
    const fullText = `${companyName} ${signalDetails} ${contactInfo}`;
    const matched  = matchedPEFirm(fullText);

    if (!matched) {
      skipped++;
      continue;
    }

    console.log(`[Reclassify] ${companyName}: matched PE firm "${matched}"`);

    if (isDryRun) {
      console.log(`  → DRY RUN: would update Signal Type to 'PE Acquisition'`);
      reclassified++;
      continue;
    }

    try {
      await base('Signals').update(record.id, {
        'Signal Type': 'PE Acquisition',
      });
      reclassified++;
      console.log(`  → ✅ Updated`);
    } catch (err) {
      errors++;
      console.log(`  → ❌ Error: ${err.message}`);
    }

    await new Promise(r => setTimeout(r, 250)); // Airtable rate limit
  }

  console.log(`\n${'─'.repeat(60)}`);
  console.log(`BACKFILL COMPLETE ${isDryRun ? '(DRY RUN)' : ''}`);
  console.log(`Reclassified: ${reclassified} | Skipped (not PE): ${skipped} | Errors: ${errors}`);
  console.log(`${'─'.repeat(60)}`);
}

backfillPE().catch(err => {
  console.error('Backfill failed:', err.message);
  process.exit(1);
});
