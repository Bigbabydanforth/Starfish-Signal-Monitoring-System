# Agent Operating Guide

> **STATUS: FULLY BUILT AND DEPLOYED (2026-11-05; HubSpot Enrollment Gate + IPO/SEC EDGAR + Competitive Arena)**
> All phases complete. System is live in production. Do not treat this as a planning doc — the system is built.
> For current state, read this file and project_specs.md alongside the codebase.
> Production pipeline runs on Railway at **6:40 AM EST Mon/Wed/Thu** (`40 6 * * 1,3,4`) with a 90-minute timeout guard.
> Dedicated HubSpot auto-push cron runs at **8:00 AM EST Tue/Wed/Thu** (`0 8 * * 2,3,4`).
> Multi-tier HubSpot routing with A/B testing (Starfish sequences vs. Claude Sonnet 10-touch emails with prompt caching).
> Claude-group routing: BSI→Cole (permanent), News/Press→Andrew (permanent), Job Change/M&A/Funding→David, Website Visitor/Rebrand→Zack.
> Three-layer sign-off enforcement: MASTER_PROMPT instruction + generateClaudeEmails.js guard + substituteTokens guard in all 6 files.
> {{sender.firstname}} token permanently removed from all email generation paths.
> 326 contacts retroactively fixed for wrong/missing meeting links via fix_meeting_links.js.
> Dashboard deployed on Vercel, API + pipeline on Railway.
> HubSpot Enrollment Gate live (HS_GATE_MODE=log): signal_enroll_status property guards all sequence enrollment. 257 contacts pre-stamped ready.
> IPO/SEC EDGAR signal type added (8th source, sequential after parallel fetch). Competitive Arena infrastructure built (detection logic pending Zack/Cole definition).
> All .cjs files converted to ESM .js. TELEGRAM_DISABLED guard added to prevent test Telegram noise.

These instructions help turn human prompts into reliable, repeatable systems.

AI can guess.  
This system is designed to behave.

---

# How This Project Works

There are two important files:

- `instructions.md` → Defines how the system should behave.
- `project_specs.md` → Defines what we are building.

The agent must follow both.

**Project:** Starfish Intent Signal Monitoring System (Full Production Build)  
**Client:** Starfish Co. (David Kessler, Zack Kessler)  
**Budget:** $6,500 USD  
**Timeline:** Full Production Delivery  
**Purpose:** Automated system that monitors 6 data sources (PDL, Apollo, MediaStack, PredictLeads, NewsAPI, AudienceLab) for companies showing "intent signals" across 7 signal types (Job Change, M&A Activity, Brand Strategy Intent, Website Visitor, News/Press, Rebrand, Funding) indicating they might need branding/marketing services. System filters for qualified companies ($50M+ revenue OR Series A+ funding, 250+ employees, US-based, excluding government entities and non-profits), removes duplicates with 90-day Airtable history check and within-batch domain deduplication, executes Universal Broadcast Search for up to 4 executive contacts per company, assigns staggered Send Days (Days 1–5), verifies PDL signals via Telegram, scores priority and enriches with Claude API, saves to Airtable, syncs to a client-facing Google Sheet, provides a React Signal Dashboard with inline editing and individual contact push, generates 10-touch Claude emails with prompt caching, pushes to HubSpot with soft-launch throttling, and sends email digests.

---

# Step 1: Define the Project First

Before writing any code, you must:

1. Create a file called `project_specs.md`
2. Clearly define:
   - What inputs the system receives (6 API data sources: Apollo, PDL, MediaStack, PredictLeads, NewsAPI, AudienceLab)
   - What workflows exist (8 core workflows + HubSpot push/queue subsystem)
   - What tools are being used (PDL API, Apollo API, MediaStack API, PredictLeads API, NewsAPI, AudienceLab, Claude API, Airtable, SMTP, Telegram Bot API, HubSpot API, Railway, Vercel, Node.js cron)
   - What outputs are expected (qualified signals via email digest, Airtable, Google Sheets, HubSpot CRM, and React Dashboard)
   - Where data is stored (Airtable for live signals, persistent volume for cursors, `.tmp/` for daily run logs with automatic 7-day retention)
   - Where the system will be deployed (Railway for monitor pipeline + Express API; Vercel for React dashboard)
   - What "done" looks like (system runs automatically on schedule, produces qualified signals, zero duplicates, email delivers successfully, client confirms receipt)
3. Show the file
4. Wait for approval

No code should be written before this file is approved.

---

# How the Agent Is Structured

The system has three layers:

## How this works (simple)

- **Instructions** = what we want to happen (in `instructions/`)
- **Decision** = NO user decision needed - runs automatically on cron schedule
- **Actions** = the real work (JavaScript scripts in `execution/` and `hubspot/`)

The agent runs automatically. Everything is triggered by the cron schedule on Railway:
- Pipeline cron: `40 6 * * 1,3,4` (6:40 AM EST Mon/Wed/Thu)
- HubSpot batch push cron: `0 8 * * 2,3,4` (8:00 AM EST Tue/Wed/Thu)

**Important:** This system has NO user interaction during automated runs. Manual actions are performed via the React Dashboard.

---

# File Structure

```
starfish-signal-monitor/
├── instructions/                         # Workflow specifications
│   ├── workflow_1_fetch_signals.md
│   ├── workflow_2_filter_signals.md
│   ├── workflow_3_deduplicate.md
│   ├── workflow_3b_verify_pdl.md
│   ├── workflow_4_save_to_airtable.md
│   ├── workflow_4b_sync_sheets.md
│   ├── workflow_5_send_email.md
│   └── workflow_6_telegram_monitoring.md
├── execution/                            # Workflow implementations
│   ├── main.js                           # Orchestrator + crons + 90-min timeout guard + health check
│   ├── workflow_1_fetch_signals.js       # Fetches from all 6 sources in parallel
│   ├── workflow_2_filter_signals.js      # 10-step filter pipeline + reclassifications + Claude enrichment
│   ├── workflow_3_deduplicate.js         # Company::type dedup, domain dedup, 90-day Airtable history check
│   ├── workflow_3b_verify_pdl.js         # Telegram PDL verification (manual approve/drop)
│   ├── workflow_4_save_to_airtable.js    # Universal broadcast contacts, send days, batch-insert + email verification
│   ├── workflow_4b_sync_sheets.js        # Syncs verified signals to Google Sheets
│   ├── workflow_5_send_email.js          # Sends HTML email digest
│   ├── workflow_6_telegram_monitoring.js # QA summary to Gideon (silent)
│   ├── send_missing_to_starfish.js        # One-time: find Airtable records not in Sheets → append rows + email Starfish
│   ├── backfill_to_sheets.js             # One-time: rewrite all Sheets rows from Airtable (--dry-run, --date flags)
│   ├── get_refresh_token.js              # One-time: regenerate Google OAuth2 refresh token when invalid_grant occurs
│   ├── enrich_airtable.js                # Enrich existing Airtable records
│   └── utils/
│       ├── api_clients.js                # Apollo, PDL, MediaStack, PredictLeads, NewsAPI
│       ├── claude_client.js              # Claude API enrichment (Anthropic SDK)
│       ├── airtable_client.js            # Airtable read/write/update/delete
│       ├── email_client.js               # SMTP send
│       ├── email_validator.js            # Shared isFakeEmail() validation
│       ├── telegram_client.js            # Telegram Bot API (messages + inline keyboard)
│       ├── text_parsing.js               # Company name extraction, HQ parsing, formatting
│       ├── date_helpers.js               # Date formatting, timezone helpers
│       ├── known_domains.js              # Shared KNOWN_DOMAINS map + getKnownDomain()
│       ├── sheets_client.js              # Google Sheets OAuth2 client (append + rewrite)
│       ├── puppeteer_email_finder.js     # Shared browser pool (N Chrome processes) + domain validation + email discovery
│       ├── circuit_breaker.js            # Per-run circuit breaker for Apollo + Hunter APIs
│       └── audiencelab_client.js         # AudienceLab API client (Website Visitor + Intent, cursor pagination)
├── hubspot/                              # HubSpot CRM & Multi-Touch Sequence Engine
│   ├── hsHttp.js                         # HubSpot HTTP client — fetch wrapper with 429/5xx exponential backoff
│   ├── enrollmentGate.js                 # Enrollment gate: startup check, circuit breaker, check/release logic, direct-enroll path
│   ├── enrollmentQueue.js                # Throttling queue (50/300/900 daily limits) & outreach day gates — calls enrollmentGate
│   ├── sequenceRouting.js                # Dynamic sequence routing, owner mappings, Cole/Andrew split
│   ├── pushSignalToHubSpot.js            # Signal push, contact/company association, token substitution, sign-off guard
│   ├── generateClaudeEmails.js           # 10-touch Claude Sonnet generator with prompt caching
│   ├── pushPendingSignals.js             # Batch pusher for unpushed Airtable records (cron 8 AM EST)
│   ├── manualEnrollment.js               # CLI utility for manual sequence enrollment
│   ├── testSequenceIds.js                # Sequence validation test
│   └── testClaudePipeline.js             # Test Claude email generation and token substitution
├── scripts/                              # Maintenance, backfill, audit, and one-time fix utilities
│   ├── fix_meeting_links.js              # Audit & fix wrong/missing booking links for all pushed claude-group contacts
│   ├── fix_sender_signoff.js             # Retroactive sign-off cleanup — strips "Best,\nAndrew/Cole/etc." from stored emails
│   ├── fix_placeholder_tokens.js         # Token replacement — substitutes {{contact.firstname}}, {{contact.company}}, etc.
│   ├── generate_claude_emails_backlog.js # Backfill 10-touch Claude emails for contacts missing generated copy
│   ├── generate_missing_claude_emails.js # Backfill touches 8–10 (or 7–9 for Website Visitor) for old 7-touch contacts
│   ├── generate_email_subjects_only.js   # Backfill subject lines for contacts missing subjects
│   ├── enrich_rebrand_skipped.js         # Enrich Rebrand contacts that were skipped during live pipeline run
│   ├── reroute_rebrand_to_new_sequence.js# Moves Rebrand contacts to new HubSpot sequences (310220684 / 310704131)
│   ├── push_backlog_signals.js           # Push Airtable records that missed the automated HubSpot cron window
│   ├── audit_hubspot_contacts.js         # Audit all HubSpot contacts for correctness and completeness
│   ├── check_pushed_contacts.js          # Report on contacts already pushed to HubSpot
│   ├── check_unpushed_signals.js         # List Airtable signals not yet pushed to HubSpot
│   ├── check_pipeline_stats.js           # Summary stats for the live pipeline (signal counts, push rates)
│   ├── scan_incomplete_claude_emails.js  # Find contacts with missing or incomplete Claude email touches
│   ├── scan_unenrolled_contacts.js       # Find HubSpot contacts pushed but not enrolled in sequences
│   ├── reverify_database.js              # Re-run email verification on stored contacts
│   ├── re_enrich_contacts.js             # Re-run Apollo/Hunter enrichment on stored contacts
│   ├── enrich_no_contact_signals.js      # Fill in missing contact info for signals that had no contact on insert
│   ├── enrich_ma_acquired_company.js     # Fill Acquired Company field for M&A signals missing that data
│   ├── fix_bci_owner_contacts.js         # Fix HubSpot Owner ID for BCI contacts assigned wrong owner
│   ├── fix_bci_email_contacts.js         # Fix contact email mismatches in BCI records
│   ├── clean_hubspot_contacts.js         # Remove duplicate or test contacts from HubSpot
│   ├── backfill_email_subjects.js        # Earlier subject backfill utility (superseded by generate_email_subjects_only.js)
│   ├── check_hubspot_sequences.js        # List all active HubSpot sequences and their IDs
│   ├── list_hubspot_properties.js        # List all custom contact properties configured in HubSpot
│   ├── check_new_signals.js              # Quick check on most recent Airtable signal records
│   ├── check_audiencelab_signals.js      # Audit AudienceLab (Website Visitor + BSI) signal quality
│   ├── check_contact_titles.js           # Verify contact titles meet target seniority rules
│   ├── count_rebrand_signals.js          # Count Rebrand signal records in Airtable
│   ├── test_airtable_email_fields.js     # Verify Airtable email body fields are populated correctly
│   ├── test_audiencelab.js               # Test AudienceLab API connection and cursor state
│   ├── test_sender_fix.js                # Test sign-off guard and sender token substitution logic
│   ├── get_refresh_token.js              # Regenerate Google OAuth2 refresh token (run when invalid_grant occurs)
│   ├── backfill_enroll_status_dry_run.js # Dry-run: scan signal contacts, report what would be stamped (no writes)
│   ├── backfill_enroll_status_apply.js   # Apply: stamp signal_enroll_status on signal contacts (--confirm required)
│   └── gate_monitor.js                   # Gate health monitor: counts by status, circuit-breaker check, Telegram report
├── data/
│   ├── proof_clients.js                  # Starfish reference proof clients for Claude email prompts
│   ├── sec_edgar.js                      # SEC EDGAR EFTS fetcher: US filter, CIK dedup, filing excerpt fetch, run log write
│   ├── sec_classifier.js                 # Claude Haiku IPO classifier with prompt caching
│   ├── competitive_arena_detector.js     # Competitive Arena detection (logic pending Zack/Cole definition)
│   └── pe_firms.js                       # PE firms reference data for PE Acquisition signal type
├── templates/
│   └── email_template.html               # Handlebars HTML email template
├── .tmp/                                 # Run logs (streamed stdout/stderr), raw data, audit logs (auto-purged >7 days)
│   └── .gitkeep
├── .env                                  # API keys — NEVER commit
├── .env.example                          # Variable names with empty values
├── .gitignore
├── package.json
└── README.md
```

**Key Points:**
- Every workflow has TWO files: `.md` in `instructions/` and `.js` in `execution/`
- Full pipeline run log streamed to `.tmp/run_log_YYYYMMDD_HHMMSS.txt` with automatic 7-day retention
- Cursors persisted across runs on persistent volume (`pdl_cursor.json`, AudienceLab cursor)
- AudienceLab cursor committed *only* after successful Airtable insertion
- Live signal data goes to Airtable only
- HubSpot engine handles contact/company upsert, sequence enrollment, and multi-touch Claude emails

---

---

# Development Rules

## Rule 1: Always Read First

Always read:
- `instructions.md` (this file)
- `project_specs.md` (what we're building)

Before taking action.

**For Starfish specifically:**
- Check `project_specs.md` for exact API parameters
- Check `project_specs.md` for exact filtering rules ($50M+ OR Series A+, 250+ employees, US-based HQ)
- Check `project_specs.md` for exact job titles to track (CMO, VP Marketing, SVP Brand, Head of Marketing, Director of Marketing)
- Check `project_specs.md` for exact email template structure
- Check `project_specs.md` for exact Airtable field names and types

**DO NOT guess any of these details. They are ALL specified in project_specs.md.**

---

## Rule 2: JavaScript Only

All scripts must be written in JavaScript (Node.js).

**Required packages for this project:**
- `axios` - for API calls (Apollo, PDL, MediaStack, PredictLeads, NewsAPI, Hunter, Telegram)
- `@anthropic-ai/sdk` - Anthropic SDK for Claude API enrichment
- `node-cron` - for scheduling daily 5 AM EST runs
- `airtable` - official Airtable SDK
- `nodemailer` - for SMTP email sending
- `dotenv` - for loading environment variables
- `express` - for health check endpoint
- `puppeteer` - for domain discovery + email scraping (shared browser pool)
- `googleapis` - for Google Sheets OAuth2 integration
- `handlebars` - for HTML email template rendering
- `juice` - for inlining CSS in email HTML (Gmail compatibility)

**No other languages allowed.** No Python scripts. No shell scripts beyond npm commands.

---

## Rule 3: Every Workflow Has Two Files

Each workflow must include:
- A markdown file in `instructions/` (describes what the workflow does)
- A matching JavaScript file in `execution/` (implements the workflow)

Do not run code unless both exist.

**For Starfish, there are 8 workflows:**

1. **workflow_1_fetch_signals.md + workflow_1_fetch_signals.js**
   - Fetches data from all 6 sources in parallel via `Promise.allSettled`: Apollo, PDL, MediaStack, PredictLeads, NewsAPI, AudienceLab.
   - PDL is primary job change source (accurate dates via SQL filter). Apollo is secondary (requires PDL date verification; 1-year pre-filter before PDL calls).
   - PDL pagination uses a persistent JSON scroll token cursor (`pdl_cursor.json`) saved on `RAILWAY_VOLUME_MOUNT_PATH` (or `.tmp/` fallback) to paginate across daily runs.
   - Both Apollo and PDL load existing Airtable LinkedIn URLs into memory to skip already-saved people before enrichment.
   - PredictLeads fetches from `GET /companies/discover/news_events` with pagination up to 5 pages (150 events max, 30 per page) with query parameters `events_category=events` and `category=events`. Uses regex & keyword matching (`event_type === 'brand_updates'`, `rebrand`, `acquisition`, `merger`) to extract both Rebrands and M&A deals.
   - NewsAPI queries 6 targeted wire-service endpoints (3 M&A/Funding, 3 Job Change press releases) restricted to major PR wire domains (`prnewswire.com`, `businesswire.com`, `globenewswire.com`, etc.) with syndicated headline deduplication (`normalizeWireHeadline`).
   - MediaStack uses HTTPS (paid plan), ~30 keyword queries with a 90-day lookback window (`date: ${ninetyDaysAgo},${today}`) for rebrands, funding, M&A, and job change press releases.
   - AudienceLab fetches Website Visitor (SuperPixel, capped at 300) and Brand Strategy Intent (Intent, capped at 200). Pagination cursors are saved to persistent storage (`/data/audiencelab_cursor.json` or `RAILWAY_VOLUME_MOUNT_PATH`) **only after Airtable write succeeds** in Workflow 4 to prevent lost leads.
   - Pipeline guard: Enforces a 90-minute maximum execution timeout (`PIPELINE_TIMEOUT_MS = 90 * 60 * 1000`) with Telegram alert on exceedance.
   - Unified logging: Full stdout/stderr stream is tee'd to `.tmp/run_log_YYYYMMDD_HHMMSS.txt`. Startup routine purges `.tmp/` files older than 7 days.
   - Saves raw responses to `.tmp/` and returns combined array of raw signals.

2. **workflow_2_filter_signals.md + workflow_2_filter_signals.js**
   - 10-step sequential filter pipeline, ordered cheapest to most expensive:
   - **Step 2.1 Government filter**: Drops municipal, county, federal, and state entities (City of X, County of X, Department of X, etc.).
   - **Step 2.2 Non-profit/charity filter**: Drops missionary unions, charities, foundations, churches, and 501(c)(3) entities.
   - **Step 2.3 Revenue/funding filter**: $50M+ annual revenue OR Series A+ funding. Rebrand signals bypass. PDL auto-passes when Apollo returns no revenue (PDL SQL already verified $50M+).
   - **Step 2.4 Employee count filter**: 250+ minimum, benefit of doubt when missing.
   - **Step 2.5 Job title filter**: For Job Change signals, checks marketing keywords + C-Suite (CCO/Chief Communications Officer added). Strict BSI filtering rules are applied to ensure only valid marketing roles (or C-Suite fallbacks) pass.
   - **Step 2.6 Start date filter**: Job Change only; validates that start date is within 90 days via round-trip date parsing.
   - **Step 2.7 Geography filter**: US-based HQ, with secondary checks for foreign currencies and compound TLDs (e.g. `.com.au`).
   - **Step 2.8 Apollo geo-verification**: API call for signals with missing country data.
   - **Step 2.9 News job change verification**: Enriches job change articles via Apollo for corporate revenue and location.
   - **Step 2.10 News/Press reclassification**:
     - **A2: Rebrand Reclassification**: Articles indicating corporate renames or rebrands reclassified to `Rebrand`.
     - **A3: Funding Reclassification**: Separates venture capital and private equity funding rounds into `Funding` signal type.
     - **A4: Job Change Reclassification**: Reclassifies executive appointment press releases into `Job Change`.
   - **Step 2.10b Claude M&A Classification (`classifyMaSignal`)**: Uses Claude to parse M&A announcements, extract acquiring vs acquired company, deal size, and industry.
   - **M&A Revenue & C-Suite verification**: At least one party must be $50M+ (or receives_financing), and `fetchMaCSuite` fetches C-Suite/marketing executives at the acquiring company so Starfish knows who to contact.
   - **Claude enrichment**: Adds priority (`HIGH`, `MEDIUM`, `LOW`), brief, contact_approach, and **bespoke signal flag** with `bespoke_reason` for Fortune 100 / $1B+ deals requiring handcrafted executive outreach.
   - Returns filtered + enriched signals (spanning 7 signal types: Job Change, M&A Activity, Brand Strategy Intent, Website Visitor, News/Press, Rebrand, Funding).

3. **workflow_3_deduplicate.md + workflow_3_deduplicate.js**
   - Filter garbage names (drops headlines, author bylines, and non-company strings).
   - Merge duplicates within incoming batch: Grouped by normalized company name AND signal type (`${normalizedCompany}::${signalType}`). If a company is seen 2+ times across sources, its priority is boosted.
   - Query Airtable `Signals` table for records from the last 90 days using `IS_AFTER(CREATED_TIME(), DATEADD(TODAY(), -91, 'days'))` — paginates automatically with no database size limit.
   - Normalize company names (lowercase, strip non-alphanumeric, remove corporate designations like Inc, LLC).
   - Check incoming signals against recent Airtable names AND perform within-batch domain deduplication (`acceptedDomains`) to prevent multiple signals from the same web domain.
   - Deduplication cap alert: Telegram alert at 4,500 and 5,000 records to warn before Airtable limits.
   - On Airtable query failure: retry once, then pass all signals through + Telegram alert.
   - **Step 3.4b Cross-Type Bespoke Suppression (`bespoke_cross_type_suppressed`)**: If a company has a bespoke signal in the current run, any standard automated signals for that company are tagged as suppressed from automated enrollment so the team can conduct unified handcrafted outreach.
   - Saves final deduplicated signals and audit trail of removed duplicates to `.tmp/`. Returns array of unique signals.

3b. **workflow_3b_verify_pdl.md + workflow_3b_verify_pdl.js**
   - Runs immediately after Workflow 3 (deduplication).
   - PDL Job Change signals are sent to Gideon's Telegram for manual LinkedIn verification.
   - Non-PDL signals (News/Press, M&A, Rebrand, Funding, BSI, Website Visitor) pass through automatically — no verification needed.
   - Each signal gets inline keyboard buttons with batchId to prevent session hijacking.
   - Polls for responses up to 1 hour — auto-approves on timeout.
   - Returns approved PDL signals + all other signals.

4. **workflow_4_save_to_airtable.md + workflow_4_save_to_airtable.js**
   - Apollo company enrichment (with per-run Map cache to prevent duplicate API calls).
   - KNOWN_DOMAINS map checked before Apollo (instant, no API call).
   - **Universal Broadcast Search (A1)**: Runs `findBroadcastContacts()` across ALL signal types (Job Change, M&A, Rebrand, News/Press, Website Visitor, BSI) to fetch up to 4 senior leaders per company. For M&A, runs broadcast search at BOTH acquiring and acquired companies.
   - **Send Day Assignment (A2)**: `getSendDay()` assigns staggered outreach schedules:
     - Day 1: CMO / VP Marketing
     - Day 2: CEO / President
     - Day 3: COO
     - Day 4: Director of Marketing / Brand Director
     - Day 5: Head of Communications / PR
     - Saved to Airtable `Send Day`, pushed to HubSpot `send_day`, and badged in email digest.
   - **Domain Validation Enforcement (A8)**: `_isEmailDomainValid()` handles country-code TLD edge cases (rejects `@sunlife.com.ph` for `sunlife.com`) and is enforced at every contact-save path.
   - **Extended Title & MLM Filter (A9)**: `REJECTED_TITLE_WORDS` expanded; `isEmploymentStatusRejected()` drops job-seekers ("Open to Work", "Freelance"); `isMLMDistributor()` drops inflated ranks at direct-sales companies.
   - **Name Completeness Check (A11)**: `isNameComplete()` drops single-letter initials (e.g. "Adeline H") and placeholder names ("Unknown", "N/A") before saving.
   - **Corporate Employee Check**: `isCorporateEmployee()` rejects non-corporate profiles.
   - **Multi-Stage Email Verification**: `verifyEmail()` cascade (Hunter verify, SMTP/DNS syntax, MX checks).
   - **Claude Email Pre-generation**: Generates or attaches 10 Claude email touches (`email_1_subject` ... `email_10_body`) directly during Airtable insertion or backlog enrichment.
   - Formats signals for Airtable schema (7 signal types: Job Change, M&A Activity, Brand Strategy Intent, Website Visitor, News/Press, Rebrand, Funding).
   - Batch inserts to Airtable (max 10 per batch, individual fallback on batch failure; 30s write timeout).
   - Verifies insertion success; **commits AudienceLab pagination cursor** to persistent volume only after Airtable save succeeds.
   - Returns count of records saved.

4b. **workflow_4b_sync_sheets.md + workflow_4b_sync_sheets.js**
   - Runs after Workflow 4.
   - Standard path: fetches today's Airtable records (Eastern Time date filter) and appends to Google Sheet.
   - AudienceLab separate-base path: syncs directly from in-memory pipeline signals when `AUDIENCELAB_AIRTABLE_BASE_ID` is set (the only way to include AudienceLab records when they're in a separate base).
   - Uses `values.append()` — finds the true last data row automatically, immune to blank column A gaps.
   - OAuth2 with refresh token (no service account). If Sheets write fails with `invalid_grant`, run `node execution/get_refresh_token.js` to regenerate `GOOGLE_REFRESH_TOKEN`.
   - Data starts at row 5 (rows 1-4 = client dashboard header); 15 columns matching Airtable fields.
   - Non-critical — failure never blocks email workflow (`SKIP_SHEETS_SYNC=true` bypasses sync).

5. **workflow_5_send_email.md + workflow_5_send_email.js**
   - Generates HTML email from Handlebars template.
   - Groups signals by priority (HIGH, MEDIUM, LOW) plus a "Research Needed" section for BSI signals with no contact found.
   - Displays Send Day badges and broadcast contact summaries.
   - Sends via SMTP/Gmail (port 465, SSL) to configured recipients (validates recipients list before sending).
   - CSS inlined via juice for Gmail compatibility. Retry once on failure with 30s delay. Logs email delivery status.

6. **workflow_6_telegram_monitoring.md + workflow_6_telegram_monitoring.js**
   - Formats summary message for Telegram and sends to Gideon's Telegram (silent monitoring).
   - Always runs, even after errors in earlier workflows. For QA and error alerts only.

7. **HubSpot CRM Integration & Sequence Engine (`hubspot/`)**
   - **Sequence Routing (`sequenceRouting.js`)**: Dynamic sequence lookup based on signal type, company tier ($50M-$250M, $250M-$1B, $1B+), and sender profile.
   - **SENDER_CONFIGS** — 5 configured senders:
     - `david@starfishco.com` — David (Job Change / M&A / Funding signals)
     - `zack@starfishco.com` — Zack (Website Visitor / Rebrand signals)
     - `zack@starfishbci.com` — Zack BCI account (dedicated BSI/BCI sequences)
     - `andrew@starfishco.com` — Andrew Bell (News/Press; Starfish alternating)
     - `cole@starfishco.com` — Cole Straughn (Brand Strategy Intent; Starfish alternating)
     - Fallback: `{ firstName: '', meetingLink: null }` — null meetingLink prevents broken `href=""` anchor tags.
   - **Routing Rules (PERMANENT — do not change):**

     | Group | Signal Type | Sender |
     |-------|-------------|--------|
     | Claude | Brand Strategy Intent (BSI) | Cole Straughn (fixed) |
     | Claude | News/Press | Andrew Bell (fixed) |
     | Claude | Job Change / M&A / Funding | David |
     | Claude | Website Visitor / Rebrand | Zack |
     | Starfish | All types | 50/50 Cole/Andrew alternating (module-level counter) |

   - **A/B Testing Framework**:
     - General signals: 75% Starfish Control / 25% Claude Variant.
     - BSI signals: 50% Starfish / 50% Claude.
     - Bespoke signals: 100% Starfish / 0% Claude (exempt from automated Claude testing).
     - Recorded as `ab_test_group` ('Starfish' or 'Claude') in Airtable and pushed to HubSpot.
   - **Claude Multi-Touch Generator (`generateClaudeEmails.js`)**:
     - Uses Anthropic Claude Sonnet (`claude-sonnet-4-6`) for email generation; `claude-haiku-4-5-20251001` for signal enrichment.
     - Touch counts: 10 touches for all signal types; 9 touches for Website Visitor.
     - Uses **Prompt Caching** (`cache_control: { type: 'ephemeral' }`) at two breakpoints: (1) `MASTER_PROMPT` instructions and (2) `SIGNAL_BLOCKS` context — reduces latency up to 80% and cuts token cost significantly.
     - Injects real proof clients from `data/proof_clients.js` based on signal type and industry.
     - Embeds sender's personalized booking link in HTML anchor calls-to-action.
     - When `sender.meetingLink` is null, instructs Claude to write meeting requests as plain text only — never invent a URL.
   - **Three-Layer Sign-Off Enforcement (all emails must end with "Best," only — no sender name after it):**
     1. **MASTER_PROMPT instruction**: "Sign off every email body with 'Best,' on its own line only. Do NOT write a sender name after it."
     2. **generateClaudeEmails.js programmatic guard** (runs after JSON parse on every `_body` key):
        ```js
        const SIGN_OFF_GUARD = /(\nBest,[ \t]*\n)(\s*[A-Z][a-z]+\s*)$/;
        emails[key] = original.replace(SIGN_OFF_GUARD, '\nBest,');
        ```
     3. **substituteTokens() guard** (runs in all 6 files — pushSignalToHubSpot.js, generate_claude_emails_backlog.js, generate_missing_claude_emails.js, fix_placeholder_tokens.js, enrich_rebrand_skipped.js, reroute_rebrand_to_new_sequence.js):
        ```js
        .replace(/\nBest,[ \t]*\n\s*[A-Z][a-z]+\s*$/, '\nBest,')
        ```
   - **`{{sender.firstname}}` Token Permanently Removed:**
     - `substituteTokens()` in all 6 files strips `{{sender.firstname}}` → `''` with a comment: `// removed — sign-off is "Best," only, no name`
     - Never used in MASTER_PROMPT; never generated by Claude.
   - **Meeting Link Routing Rules (for `fix_meeting_links.js` and `substituteTokens`):**
     - Job Change / M&A Activity / Funding → David's link (`david5100` slug)
     - Website Visitor / Rebrand → Zack's link (`zack-kessler` slug)
     - Brand Strategy Intent → Cole's link (`cole-straughn` slug) ← permanent
     - News/Press → Andrew's link (`andrew3223` slug) ← permanent
   - **Token Substitution & Clean-up (`pushSignalToHubSpot.js`)**:
     - Replaces tokens: `{{contact.firstname}}`, `{{contact.company}}`, `{{owner.meetings_link}}`, `{{TargetCo}}`, `{{Sector}}`.
     - `{{sender.firstname}}` → `''` (stripped, never substituted with a name).
     - Sign-off guard strips any hallucinated sender name appearing after "Best,".
     - Upserts contact, creates/associates company, backfills Airtable with `hubspot_contact_url` and `hubspot_company_id`.
   - **Rebrand Sequences (permanent IDs):**
     - Starfish Rebrand sequence: `HS_SEQ_REBRAND_STARFISH = 310220684`
     - Claude Rebrand sequence: `HS_SEQ_REBRAND_CLAUDE = 310704131`
   - **HubSpot HTTP Client (`hsHttp.js`)**:
     - Thin `fetch` wrapper for all HubSpot API calls.
     - Automatic exponential backoff on 429 (rate-limit) and 5xx errors.
     - Token read from `HUBSPOT_PRIVATE_APP_TOKEN`. Never logged.
   - **Enrollment Gate (`enrollmentGate.js`)**:
     - Guards every contact before any property write or sequence enrollment.
     - Startup check: verifies `signal_enroll_status` property exists in HubSpot with all 6 values (`ready`, `in_workflow`, `enrolled`, `no_route`, `legacy`, `skip`). Fails closed if missing.
     - Circuit breaker: blocks the run if 100+ contacts are stuck as `ready` (workflow may be off).
     - Per-run cap: `HS_GATE_RUN_MAX` contacts released per run (default 10, production 50).
     - Protected statuses (`legacy`, `skip`, `enrolled`, `in_workflow`, `no_route`) are never overwritten — no property writes, not even send_day or A/B group.
     - Modes: `off` = gate does nothing (safe default). `log` = reads and logs, zero writes. `on` = full gate.
     - `signal_enroll_status` values: `ready` (new, release to workflow) | `in_workflow` (delay queue) | `enrolled` (placed in sequence) | `no_route` (workflow ended without sequence) | `legacy` (pre-gate contact, never enroll) | `skip` (manual suppression).
     - Backfill scripts (`backfill_enroll_status_dry_run.js`, `backfill_enroll_status_apply.js`): stamp pre-gate contacts as `legacy`; stamp new unprocessed contacts as `ready` using `--newer` + `--status=ready` flags.
   - **Throttling Queue (`enrollmentQueue.js`)**:
     - Calls enrollment gate before writing any HubSpot property.
     - Soft-launch throttle caps based on `LAUNCH_DATE`: Week 1 = 50/day, Week 2 = 300/day, Week 3+ = 900/day.
     - Outreach day restriction: Only enrolls contacts on Tuesday, Wednesday, and Thursday.
   - **Automated Batch Push (`pushPendingSignals.js`)**:
     - Runs via cron at 8:00 AM EST Tue/Wed/Thu (`0 8 * * 2,3,4`), querying Airtable for unpushed records from the last 3 days and pushing up to 20 records per batch.

---

## Maintenance & Backfill Scripts (`scripts/`)

These scripts are **run manually from the terminal** by Gideon — never triggered by the automated pipeline. Each script is standalone (reads `.env` via `--env-file=.env`) and designed to fix or enrich records already in Airtable and HubSpot.

**Sign-off & Token Fixes:**
- **`fix_sender_signoff.js`** — Retroactively strips hardcoded sender names baked into stored email bodies (e.g. "Best,\nAndrew"). Updates both Airtable and HubSpot. Result: 676/685 contacts cleaned in first run; re-run caught the remainder.
- **`fix_placeholder_tokens.js`** — Substitutes `{{contact.firstname}}`, `{{contact.company}}`, `{{owner.meetings_link}}`, `{{TargetCo}}`, `{{Sector}}` in all email bodies stored in Airtable. Also runs sign-off guard and `{{sender.firstname}}` removal.

**Meeting Link Fixes:**
- **`fix_meeting_links.js`** — Audits all pushed claude-group contacts for wrong or missing booking links. Patches both Airtable and HubSpot.
  - `--fix` flag applies all corrections (default is scan-only).
  - `--type="Signal Type"` filters to one signal type.
  - `--batch=N` limits how many contacts are patched per run.
  - **Two failure modes handled:** (1) WRONG LINK — wrong sender's link present, swapped in-place preserving anchor label. (2) MISSING LINK — no link at all, injects `<a href="...">Grab 20 minutes with me</a>` before "Best,".
  - Scan result from first run: 326 contacts with issues (873 wrong links, 71 missing). All 326 fixed in one `--fix` run.

**Email Content Backfill:**
- **`generate_claude_emails_backlog.js`** — Generates full 10-touch Claude email sequences for contacts that were pushed to HubSpot before the Claude email generation feature existed (or whose records are missing generated copy). Deduplicates by email — writes to all BSI records sharing an email.
- **`generate_missing_claude_emails.js`** — Generates touches 8–10 (or 7–9 for Website Visitor) for contacts that were on the old 7-touch system and are missing the final email touches.
- **`generate_email_subjects_only.js`** — Generates subject lines only (cheap — max_tokens: 600, uses `claude-haiku`). Checks each subject field individually; skips existing subjects. Result from first run: 716/723 contacts processed.

**Rebrand Re-routing:**
- **`reroute_rebrand_to_new_sequence.js`** — Moves Rebrand contacts from old sequences to the new dedicated Rebrand sequences (`310220684` Starfish / `310704131` Claude).
- **`enrich_rebrand_skipped.js`** — Enriches Rebrand contacts that were skipped during the live pipeline run (missing Claude email copy, tokens, or missing meeting links).

**Important rules for maintenance scripts:**
- Never call `getSequenceRoute()` from backfill scripts — it increments the Cole/Andrew counter as a side effect. Use local `getSenderConfig()` instead.
- Always delay 300–500ms between API calls to respect HubSpot rate limits.
- All scripts that patch HubSpot check for the contact via HubSpot Search first — never assume the contact exists.
- Run scan/dry-run mode first before applying fixes.
- Client doesn't know about this
- For QA and error alerts only

**Each workflow is independent and testable on its own.**

---

## Rule 4: Build in Small Pieces

Never build everything at once.

Instead:

1. Build one small part
2. Test it locally
3. Confirm it works
4. Then move to the next piece
5. Only connect parts after both work independently

**For Starfish, build in this exact order:**

**Phase 1: API Connections (Days 1-2)**
1. Build PDL API client (`utils/api_clients.js`) — primary job change source
2. Test PDL fetch with real API key, confirm accurate job start dates
3. Build Apollo API client — secondary job change source + company enrichment
4. Test Apollo fetch; verify PDL date override logic works
5. Build MediaStack API client
6. Test MediaStack fetch; confirm company name extraction works
7. Build PredictLeads API client using real `/discover/news_events` endpoint
8. Test PredictLeads — understand rotating 30-event feed limitation
9. Build NewsAPI client with M&A and funding queries
10. Test NewsAPI — confirm legal language queries eliminate noise
11. Save test data to `.tmp/` for each source

**DO NOT move to Phase 2 until all 5 APIs are working independently.**

**Phase 2: Filtering Logic (Days 3-4)**
1. Build company size filter function
2. Test with 20 sample companies (10 should pass, 10 should fail)
3. Confirm accuracy = 100%
4. Build geography filter function
5. Test with 20 sample companies (US vs non-US)
6. Confirm accuracy = 100%
7. Build job title filter function
8. Test with 20 sample job titles (exact matches vs variations)
9. Confirm accuracy = 100%
10. Build Claude API enrichment function
11. Test with 5 sample signals
12. Confirm JSON response format is correct
13. Integrate all filters into workflow_2

**DO NOT move to Phase 3 until filtering is 100% accurate.**

**Phase 3: Database Operations (Days 5-6)**
1. Build Airtable client (`utils/airtable_client.js`)
2. Test connection to Airtable base
3. Create 1 test record manually
4. Verify all fields populate correctly
5. Build deduplication function
6. Test with 3 duplicate companies
7. Confirm all 3 are caught
8. Build batch insert function
9. Test with 15 records (should split into 2 batches)
10. Verify all 15 appear in Airtable

**DO NOT move to Phase 4 until Airtable operations are reliable.**

**Phase 4: Email System (Day 7)**
1. Build email template (`templates/email_template.html`)
2. Test template with sample data in browser
3. Confirm formatting looks professional
4. Build SMTP email client (`utils/email_client.js`)
5. Test send to YOUR email only (not client yet)
6. Confirm email received and formatting works
7. Test with 0 signals (should still send "No new signals today")
8. Test with 10 signals (should group by priority)

**DO NOT move to Phase 5 until email works perfectly.**

**Phase 5: Telegram Monitoring (Day 7)**
1. Build Telegram client (`utils/telegram_client.js`)
2. Test send to YOUR Telegram
3. Confirm message received
4. Test with error scenario
5. Confirm error alert works

**Phase 6: Integration & Orchestration (Day 8)**
1. Build main.js orchestrator
2. Connect all 7 workflows in sequence
3. Test complete pipeline end-to-end with YOUR email
4. Confirm all workflows execute without errors
5. Verify data flow: APIs → Filter → Deduplicate → Verify PDL → Airtable → Email → Telegram
6. Check all log files for completeness

**Phase 7: Deployment (Day 8)**
1. Test locally one final time
2. Add all environment variables to Railway
3. Deploy to Railway
4. Verify health check endpoint works
5. Manually trigger one test run
6. Confirm email received
7. Check Railway logs for errors

**Phase 8: Production Testing (Days 9-10)**
1. Let cron run automatically at 5 AM EST
2. Monitor from Telegram
3. Verify email received
4. Check Airtable for new signals
5. Repeat for 3 consecutive days
6. On Day 10, switch to client email addresses
7. Confirm client receives email

**Build order is strict. Do not skip phases.**

---

## Rule 5: Deployment Checklist (Railway)

Before deploying:

1. Test locally (run `node execution/main.js` and verify all 7 workflows complete)
2. Make sure all secret keys are in `.env` locally
3. Create `.env.example` with all variable names but empty values
4. Add `.env` to `.gitignore` (NEVER commit secrets)
5. Create Railway project: `railway init`
6. Add all environment variables to Railway dashboard:
   - PDL_API_KEY
   - APOLLO_API_KEY, APOLLO_API_URL
   - MEDIASTACK_API_KEY, MEDIASTACK_API_URL
   - PREDICTLEADS_API_KEY, PREDICTLEADS_API_TOKEN, PREDICTLEADS_API_URL
   - NEWSAPI_API_KEY, NEWSAPI_API_URL
   - CLAUDE_API_KEY, CLAUDE_MODEL
   - HUNTER_API_KEY (email enrichment + domain search + pattern verify)
   - AIRTABLE_API_KEY, AIRTABLE_BASE_ID, AIRTABLE_TABLE_NAME
   - GOOGLE_SHEET_ID, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN
   - SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS
   - EMAIL_FROM, EMAIL_TO_TESTING, EMAIL_TO_PRODUCTION
   - TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
   - NODE_ENV=production
   - TZ=America/New_York
   - CRON_SCHEDULE=40 6 * * 1,3,4 (6:40 AM EST Mon/Wed/Thu for main pipeline)
   - HUBSPOT_PUSH_CRON=0 8 * * 2,3,4 (8:00 AM EST Tue/Wed/Thu for HubSpot batch push)
   - PIPELINE_TIMEOUT_MS=5400000 (90-minute timeout guard)
   - RAILWAY_VOLUME_MOUNT_PATH=/data (persistent volume for AudienceLab & PDL pagination cursors)
   - HUBSPOT_PRIVATE_APP_TOKEN (HubSpot Private App Token for contact/company upsert and sequence routing)
   - AUTO_PUSH_TO_HUBSPOT=true
   - HS_GATE_MODE=log (start in log mode; switch to on after first successful run confirmed)
   - HS_ENROLL_PAUSE=false
   - HS_GATE_RUN_MAX=50
   - HS_GATE_BREAKER_READY_MAX=100
   - HS_ENROLL_STATUS_PROP=signal_enroll_status
7. Show the deployment command: `railway up`
8. Wait for approval from Gideon
9. Deploy: `railway up`
10. Check Railway logs: `railway logs`
11. Test the health check endpoint: `curl https://your-project.railway.app/health`
12. Manually trigger one test run via Railway CLI or API
13. Verify email received in inbox
14. Check Airtable for test data
15. Confirm it works end-to-end

**Deploy checklist must be completed BEFORE considering deployment done.**

**For Starfish specifically:**
- Main pipeline cron schedule MUST be `40 6 * * 1,3,4` (6:40 AM EST Mon/Wed/Thu)
- HubSpot batch push cron MUST be `0 8 * * 2,3,4` (8:00 AM EST Tue/Wed/Thu)
- Timezone MUST be `America/New_York`
- Test run MUST send to YOUR email first (EMAIL_TO_TESTING)
- Only switch to client emails (EMAIL_TO_PRODUCTION) after 3 successful test days

---

# When Something Breaks

1. Fix the issue
2. Improve the script so it doesn't fail the same way again
3. Test again
4. Update instructions if needed

Errors are feedback.  
Each fix should make the system stronger.

**For Starfish specifically:**

**If PDL API fails:**
- Check API key is valid (`PDL_API_KEY`)
- Check SQL query syntax (PDL uses SQL-style filtering)
- Check that `job_last_changed` date format is YYYY-MM-DD
- Log raw error response to `.tmp/error_log_YYYYMMDD.txt`
- Retry once after 30 seconds
- If still fails, skip PDL and continue with Apollo as fallback

**If Apollo API fails:**
- Check API key is valid
- Check rate limits (5 requests/second max)
- Check request parameters match Apollo docs (`mixed_people/api_search`, not `people/search`)
- Log raw error response to `.tmp/error_log_YYYYMMDD.txt`
- Send Telegram alert to Gideon (NOT client)
- Retry once after 30 seconds
- If still fails, skip Apollo for this run and continue with other sources

**If MediaStack API fails:**
- Check API key is valid
- Check query parameters are correct
- Check date format is YYYY-MM-DD
- Log raw error response
- Send Telegram alert to Gideon
- Retry once after 30 seconds
- If still fails, skip MediaStack and continue

**If PredictLeads API fails:**
- Check API key (`PREDICTLEADS_API_KEY`) and token (`PREDICTLEADS_API_TOKEN`) are both set
- Endpoint is `GET https://predictleads.com/api/v3/companies/discover/news_events` — NOT a deals endpoint
- Auth uses two headers: `X-Api-Key` and `X-Api-Token`
- PredictLeads returns 0 M&A events often — this is normal (rotating 30-event feed). Only alert if the API itself errors.
- Log raw error response
- Retry twice (5s wait between). If still fails, skip PredictLeads and continue.

**If NewsAPI fails:**
- Check API key is valid (`NEWSAPI_API_KEY`)
- If 426 error: date range exceeds free plan limit — ensure `from` is at most 30 days ago
- If 429 error: rate limit — wait 60s and retry once
- Free plan: 100 requests/day. Paid plan: full 90-day history + commercial use.
- Log raw error response
- If still fails, skip NewsAPI and continue

**If Claude API fails:**
- Check API key is valid
- Check model name is correct: `claude-sonnet-4-20250514`
- Check prompt format is valid JSON
- Log the failing signal to `.tmp/claude_failures_YYYYMMDD.json`
- Assign default priority "MEDIUM" and generic brief
- Continue processing other signals

**If Airtable fails:**
- Check API key is valid
- Check base ID and table name are correct
- Check field names match exactly (case-sensitive)
- Check batch size is ≤ 10 records
- Log failing records to `.tmp/airtable_failures_YYYYMMDD.json`
- **Rate limit (429):** Wait 30 seconds, retry the full batch once. If still failing, fall back to individual record insertion.
- **Bad record (422/400):** Fall back immediately to individual insertion so one bad record can't block the rest.
- If still fails, send Telegram alert to Gideon
- Continue to email step (don't let Airtable failure block email)

**If Email fails:**
- Check SMTP credentials are valid
- Check recipient email addresses are correctly formatted
- Check email size is < 10MB
- Log error to `.tmp/email_log_YYYYMMDD.txt`
- Retry once after 30 seconds
- If still fails, send Telegram alert to Gideon
- Save email HTML to `.tmp/unsent_email_YYYYMMDD.html` for manual review

**If Telegram fails:**
- Log error silently (don't break the main pipeline)
- This is monitoring only, not critical
- Try again next run

**If Google Sheets fails:**
- Catch error, log it, send Telegram alert via `sendErrorAlert()`
- Never throw — Sheets failure is non-critical and must not block email
- Return 0 rows inserted

**Startup validation (main.js):**
- `AIRTABLE_API_KEY`, `AIRTABLE_BASE_ID`, `AIRTABLE_TABLE_NAME`, `SMTP_USER`, `SMTP_PASS` are **required**. Missing any of these causes immediate `process.exit(1)` at boot with a clear error message.
- `APOLLO_API_KEY`, `PDL_API_KEY`, `PREDICTLEADS_API_KEY`, `MEDIASTACK_API_KEY`, `NEWS_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `GOOGLE_SHEET_ID` are optional — a warning is logged if missing, the relevant source is skipped.

**Puppeteer browser pool:**
- Pool of `PUPPETEER_CONCURRENCY` (default 5) independent Chrome processes per pipeline run
- Pages acquired via `_acquireSlot()` and released via `_releaseSlot()` — each worker gets its own Chrome process
- `_releaseSlot()` bug fix (2026-06-15): When a task fails during setup, the next waiter is placed back at the front of the queue (`_waitQueue.unshift(next)`) and the slot is freed without being handed to anyone — preventing dead slots where a browser is occupied but never actually running a task.
- `closeBrowser()` drains the wait queue and closes all Chrome processes. Called in a `finally` block in `main.js` — runs even if the pipeline crashes.
- Override pool size: set `PUPPETEER_CONCURRENCY=2` in `.env` if running on a memory-constrained server.

**Date helpers (`utils/date_helpers.js`):**
- All date arithmetic (e.g. `getDateDaysAgo(n)`) anchors to "today in Eastern Time" first, then subtracts days in UTC. This prevents a UTC/Eastern off-by-one between midnight UTC and ~5 AM UTC where the server's UTC day is ahead of the Eastern calendar day.
- `getYesterdayString()` delegates to `getDateDaysAgo(1)` — they always agree.
- Never use `new Date().getDate() - n` for date arithmetic in this project. Always use `getDateDaysAgo(n)` from `utils/date_helpers.js`.

**Critical rule: One workflow failure should NOT break the entire pipeline.**

If Apollo fails, system should still process MediaStack and PredictLeads.  
If Airtable fails, system should still send email.  
System should be resilient to partial failures.

---

# Response Format

When replying, always use:

- **Plan** (3-7 bullet points)
- **What I need from you** (if anything)
- **Next action** (one clear step)
- **Errors** (explained simply)

**Example for Starfish:**

**Plan:**
- Build Apollo API client in `utils/api_clients.js`
- Add function `fetchApolloSignals()` that returns job change data
- Test with real API key
- Save test response to `.tmp/apollo_raw_test.json`
- Verify response contains expected fields

**What I need from you:**
- Approval to proceed with Apollo test
- Confirmation that test data looks correct

**Next action:**
- Create `utils/api_clients.js` and implement Apollo client

**Errors:**
- None yet (or if error occurs, explain in simple terms what broke and why)

---

# Core Principle

Define clearly.  
Build in small steps.  
Test before moving on.

Reliable systems are built intentionally.

**For Starfish:**
- This system handles production software ($6,500 Full Build)
- This system runs in production for a real client
- This system must work reliably for 3+ days before handoff
- One bug or crash could lose the full build opportunity
- Build carefully, test thoroughly, deploy confidently

**Zero tolerance for:**
- Skipping testing steps
- Assuming API responses without verification
- Hardcoding values that should be in `.env`
- Committing secrets to Git
- Deploying without local testing first
- Moving to next phase before current phase works

**Success means:**
- System runs at 5 AM EST automatically for 3+ consecutive days
- Produces 3-5 qualified signals per day
- Zero duplicates in 10-day test window
- Email delivers successfully every day
- Client is happy and approves full build

**Build with precision. This is reputation work.**

---

---

# Part 2: React Dashboard

This section covers the Starfish Signal Dashboard — a separate React application that connects to the existing signal monitor data. The signal monitor (Part 1) is already built and running. Do NOT modify it as part of the dashboard build.

**Project:** Starfish Signal Dashboard (MVP)
**Users:** David, Zack, Andrew, Cole (internal Starfish Co. team)
**Purpose:** Review AI-detected intent signals, manage outreach status, and push contacts directly to HubSpot from a branded internal tool.
**Branch:** `react-dashboard` (separate from `main` which runs the signal monitor)

---

## Dashboard Design System

You are a senior UI designer and frontend developer. Build a premium, modern, data-dense operations interface rooted in Starfish Co.'s own brand identity. This is an internal tool for a branding agency — it must look like it belongs to the same world as their client-facing site. Clean, confident, teal-driven. No emoji icons in the UI chrome (priority indicators are the only exception — 🔴 🟡 ⚪ as defined). No generic gradients. No drop shadows everywhere. Every element earns its place.

**Starfish Brand Palette (use these exact hex codes — do not substitute):**

| Role | Hex | Usage |
|------|-----|-------|
| Deep Teal (primary) | `#004b5c` | Sidebar background, page header, primary buttons, active nav items |
| Light Teal (secondary) | `#6da3ab` | Hover states, secondary badges, subtle accents, dividers |
| Charcoal (text) | `#2d2d2d` | All body text, headings, table cell content |
| Pure White | `#ffffff` | Card backgrounds, modal backgrounds, text on teal surfaces |
| Off-White (base) | `#f5f7f8` | Page background, table row alternates, empty states |

**Typography:**
- **UI font:** Inter (import from Google Fonts)
- **Data/ID font:** JetBrains Mono — used for signal IDs, revenue figures, date values
- Clear type scale: headings in `#2d2d2d`, secondary labels in `#6da3ab`, white text only on `#004b5c` surfaces

**Signal Type Badges** — muted, distinct chips per type (never all the same color):
- Job Change → teal tint (`#004b5c` at 15% opacity, `#004b5c` text)
- M&A Activity → slate blue tint
- Brand Strategy Intent (BSI) → deep teal solid (`#004b5c`)
- Website Visitor → light teal tint (`#6da3ab` at 20%)
- News/Press → charcoal tint (`#2d2d2d` at 10%)
- Rebrand → amber tint

**Priority Indicators:**
- 🔴 HIGH = `#EF4444` (red chip)
- 🟡 MEDIUM = `#F59E0B` (amber chip)
- ⚪ LOW = `#9CA3AF` (gray chip)

**Status Chips:**
- New → `#004b5c` (deep teal)
- In Progress → `#F59E0B` (amber)
- Contacted → `#16A34A` (green)
- Won → `#7C3AED` (purple)
- Not a Fit → `#6B7280` (gray)

**General rules:**
- Sidebar or top nav uses `#004b5c` as the background with white text and icons
- Page body background is `#f5f7f8`
- Cards and table rows use `#ffffff`
- Primary action buttons: `#004b5c` background, white text, `#6da3ab` on hover
- Subtle hover states on table rows (`#f5f7f8` → slightly deeper on hover)
- No flashy transitions. Smooth 150ms ease on hover only. Data is the hero.

---

## Dashboard Tech Stack

- **Language:** JavaScript (no TypeScript)
- **Framework:** React.js (Vite — NOT Next.js, NOT Create React App)
- **Backend:** Node.js + Express (REST API, same Railway deployment as the signal monitor)
- **Database:** Supabase (Postgres + Auth + RLS)
- **Auth:** Supabase Auth (email + password, session persistence via `@supabase/supabase-js`)
- **Styling:** Tailwind CSS
- **Routing:** React Router v6
- **HTTP client:** Axios
- **Deployment:** Frontend → Vercel. Backend → Railway (already deployed)
- **Key libraries:** `@supabase/supabase-js`, `react-router-dom`, `axios`, `tailwindcss`

**Important:** This is a React SPA (single-page app) built with Vite. It is NOT a Next.js app. Do NOT use server components, server actions, or anything Next.js-specific.

---

## Dashboard File Structure

```
starfish-dashboard/
├── index.html                     → Google Fonts: Inter wght@300;400;500;600;700 + JetBrains Mono
├── src/
│   ├── pages/
│   │   ├── Home.jsx               → Public landing page (/) — no sidebar
│   │   ├── Login.jsx              → Premium two-column login — no sidebar
│   │   ├── ResetPassword.jsx      → Password recovery page (/reset-password) — no sidebar
│   │   ├── SignalsTable.jsx       → Main signals list (/signals) — inside Layout
│   │   ├── SignalDetail.jsx       → Extended detail view (/signals/:id) with inline editing — inside Layout
│   │   └── AddContact.jsx         → Manual contact creation (/add-contact) with instant HubSpot push — inside Layout
│   ├── components/
│   │   ├── Layout.jsx             → Sidebar shell — wraps all authenticated pages via <Outlet />
│   │   ├── StatsBar.jsx           → Today's signal count summary (top of signals table)
│   │   ├── SignalTypeBadge.jsx    → Colored chip: Job Change / M&A / BSI / etc.
│   │   ├── PriorityBadge.jsx      → 🔴 HIGH / 🟡 MEDIUM / ⚪ LOW indicator
│   │   ├── StatusDropdown.jsx     → New → In Progress → Contacted → Won → Not a Fit (optimistic update)
│   │   ├── HubSpotButton.jsx      → Push / Pushing... / Pushed ✓ — permanently disabled after push
│   │   ├── FilterBar.jsx          → Signal type + priority multi-select filter chips
│   │   ├── ProtectedRoute.jsx     → Redirects unauthenticated users to /login
│   │   └── ErrorBoundary.jsx      → React error boundary wrapper preventing application crashes
│   ├── lib/
│   │   ├── supabase.js            → Supabase browser client (anon key only — Auth only)
│   │   └── api.js                 → Axios instance pointed at the Express backend
│   ├── App.jsx                    → Route definitions + RecoveryRedirect token interceptor
│   └── main.jsx                   → Entry point
├── .env                           → VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY, VITE_API_URL
├── .env.example
├── .gitignore
├── package.json
└── vite.config.js
```

**Backend (Express — `server/` subfolder):**
```
server/
├── routes/
│   ├── signals.js    → GET /api/signals, GET /api/signals/:id, PATCH /api/signals/:id/status,
│                        PATCH /api/signals/:id/contact, PATCH /api/signals/:id/acquired-company,
│                        PATCH /api/signals/:id/field (allowlist: industry, acquired_company, acquired_company_industry)
│   ├── hubspot.js    → GET /api/signals/:id/validate, POST /api/signals/:id/push-contact,
│                        POST /api/signals/:id/push-to-hubspot
│   └── contacts.js   → POST /api/contacts/add (Airtable insert + optional HubSpot push),
│                        POST /api/contacts/manual
├── lib/
│   └── airtable.js   → Airtable SDK client: mapRecord, getAllSignals, getSignalById,
│                        updateSignalStatus, updateHubspotPushed,
│                        getBSIBroadcastContacts, parseContactInfo, updateSignalField
└── server.js         → Express entry point, CORS (allowedOrigins array)
```

**Code organisation rules:**
- Keep API routes thin — call a service or lib function, don't put business logic in the route handler
- One component per file; co-locate page-specific components with the page if they're only used once
- Supabase service-role client ONLY on the server. Browser client ONLY in React (anon key only)
- Never use the service-role key in any frontend file
- Don't create new top-level folders without asking first

---

## Dashboard Data Flow

Think of the app like a series of requests and responses:

1. A team member visits a page or clicks a button — that's the **input**
2. A React component calls the Express API via Axios
3. The Express route queries **Airtable** (for signals) or calls HubSpot
4. The result comes back to React — that's the **output**
5. If something fails, show a clear inline error — don't silently break or console.log only

**Auth flow:**
- Supabase Auth handles login/logout (Auth only — no signal data in Supabase)
- Session is persisted automatically by `@supabase/supabase-js` (localStorage)
- Protected routes check session on mount — redirect to `/login` if no session

**Data flow:**
- Signals are stored in **Airtable** (base `appqr1HuoCv37loST`), written by the Node.js signal monitor
- Dashboard reads signals via the Express API, which uses the `airtable` SDK with `AIRTABLE_API_KEY`
- Status updates (`PATCH /api/signals/:id/status`) write the `Status` field in Airtable
- HubSpot pushes (`POST /api/signals/:id/push-to-hubspot`) write `HubSpot Pushed = true` in Airtable after a successful push
- The React dashboard NEVER writes directly to Airtable — all reads/writes go through the Express API
- `SUPABASE_SERVICE_ROLE_KEY` is NOT used by the Express server — it only needed Supabase for Auth which lives in the frontend

---

## Running the Dashboard Locally

**Frontend:**
1. Ensure `.env` has all necessary keys (see dashboard project_specs.md)
2. `npm install`
3. `npm run dev`
4. Open `http://localhost:5173`

**Backend (Express):**
1. Navigate to the `/server` folder
2. Ensure `.env` has all necessary keys
3. `node server.js` (or `npm run dev` if nodemon is configured)
4. Backend runs at `http://localhost:4000`

---

## Supabase Rules

- Always use RLS — never disable it
- Server-side Supabase client (service role) for all Express API routes
- Browser client (anon key) for Auth only in the React frontend
- The React dashboard reads signals through the Express API — NOT by calling Supabase directly from the browser
- Never expose the `service_role` key in any `.jsx` or `.js` frontend file or Vite config
- Never make any Supabase storage bucket public

**RLS policy for signals table:**
- Only the service-role key (used by the Express backend) can read/write signals
- Authenticated Supabase users (David, Zack, Andrew, Cole) can NOT read signals directly — they must go through the API
- This keeps the signal data secure even if someone inspects browser network calls

---

## Dashboard Feature Rules

### Login Page (`/login`)
- Single email + password form
- Uses Supabase Auth `signInWithPassword()`
- On success: redirect to `/signals`
- On failure: show inline friendly error message (mapped from Supabase errors)
- Session persists — user stays logged in across page refreshes
- No "Sign Up" link — accounts are created manually in Supabase Auth
- Password recovery support: users receiving recovery links are safely routed to `/reset-password`

### Password Reset Page (`/reset-password`)
- Dedicated standalone view for user password recovery
- Intercepts Supabase Auth recovery token from URL fragment (`#access_token=...&type=recovery`)
- Validates password strength and match confirmation
- Calls `supabase.auth.updateUser({ password })`
- On success: displays confirmation and redirects to `/login`
- On failure: displays actionable inline error message

### Add Contact Page (`/add-contact`)
- Standalone manual contact ingestion interface accessible via sidebar
- Allows Starfish team to manually add executive contacts and link them to company intent signals
- Form fields: First Name, Last Name, Title, Email, LinkedIn URL, Company Name, Industry, Signal Type
- Client-side validation:
  - Strict email syntax and domain checks (`isEmailDomainValid`)
  - Name completeness check (`isNameComplete`)
  - Corporate email validation (rejects generic `@gmail.com`, `@yahoo.com`, etc.)
- Actions:
  - Submits to `POST /api/contacts/add` (creates record directly in Airtable)
  - Optional instant HubSpot push: calls HubSpot API to upsert contact, associate company, and returns direct link to the record (`hubspotContactUrl`)

### Signals Table (Main View — `/signals`)
- Loads all signals from `GET /api/signals` on mount
- Columns: Company Name, Signal Type (badge), Priority (badge), Contact Name + Title, Date Detected, Status (chip), HubSpot Push (button)
- Filters: Signal Type multi-select, Priority multi-select — filter client-side (no new API call)
- Sort: Date Detected (default: newest first) and Priority (HIGH → MEDIUM → LOW) — client-side
- Click any row → navigate to `/signals/:id`
- Loading state: skeleton rows
- Empty state: "No signals found for the selected filters."
- No pagination in MVP — load all and filter client-side

### Signal Detail View (`/signals/:id`)
- Loads signal by ID from `GET /api/signals/:id`
- **Validation Status Banner**: Calls `GET /api/signals/:id/validate` on mount. If signal lacks essential fields (e.g. missing verified email, industry, or corporate domain), renders an alert banner explaining what must be completed before HubSpot push is enabled.
- **Inline Field Editing**: Allows direct inline updates for:
  - `Industry` (calls `PATCH /api/signals/:id/field` with allowlisted field name)
  - `Acquired Company` (for M&A signals; calls `PATCH /api/signals/:id/acquired-company`)
  - `Acquired Company Industry` (calls `PATCH /api/signals/:id/field`)
  - Updates save immediately to Airtable with inline confirmation.
- **Manual Contact Editor**: Drawer/modal to edit or replace contact details directly on the signal (`PATCH /api/signals/:id/contact`).
- **Broadcast Contacts Table**:
  - Displays all sibling broadcast contacts (from `getBSIBroadcastContacts`) with Send Day (Days 1–5), Name, Title, Email, LinkedIn.
  - **Individual Push Action**: Each contact row features an independent "Push Contact" button calling `POST /api/signals/:id/push-contact`, allowing reps to selectively push specific executives without pushing all contacts at once.
- Left column: Company header (name, badges, data pills for industry/revenue/funding, detected date), signal trigger box, Claude brief (teal-tinted insight block), contact approach, source URL, record metadata grid.
- Right column: Contact card (parsed name/title/email/linkedin), separator, StatusDropdown, HubSpotButton, broadcast contacts table.
- Status dropdown: Calls `PATCH /api/signals/:id/status`, saves instantly, shows "Saved ✓" inline confirmation.
- Back button: Returns to signals table (`navigate(-1)` to preserve filter state).

### Status Management
- Status options: `New` | `In Progress` | `Contacted` | `Won` | `Not a Fit`
- On change: immediate optimistic UI update + API call in background
- On API failure: revert to previous status + show inline error
- No confirmation dialog — change is instant

### HubSpot Push Button
- Label: "Push to HubSpot"
- On click: calls `POST /api/signals/:id/push-to-hubspot`
- Pre-flight check: validates record via `GET /api/signals/:id/validate`
- Loading state: button shows "Pushing..." and is disabled
- On success: button changes to "Pushed to HubSpot ✓" and becomes permanently disabled (grayed out)
- `hubspot_pushed` boolean field in Airtable determines initial button state on load
- On failure: show inline error "HubSpot push failed. Try again." — button re-enables
- Never push the same signal twice (disabled state is permanent once pushed)

### Application Error Boundary & Recovery
- Main application wrapped in `ErrorBoundary.jsx` to prevent white-screen crashes on runtime errors
- Custom recovery view with "Reload App" and graceful fallback navigation
- `RecoveryRedirect` component in `App.jsx` handles Supabase Auth password recovery hash redirects

### Stats Bar
- Shows at the top of `/signals`
- Displays: total signals today, HIGH count, MEDIUM count, LOW count
- "Today" = signals where `date_detected` equals today's date (Eastern Time)
- Updates when filters change — always shows counts for full today's dataset, not the filtered view
- Static display only — no click interaction in MVP

---

## HubSpot Integration Rules

- Use HubSpot Private App Token (stored as `HUBSPOT_TOKEN` in server `.env`)
- Never expose this token in frontend code
- Push creates or updates a Contact in HubSpot using the signal's email as the deduplication key
- After successful push: update `hubspot_pushed = true` in Supabase via the service-role client
- If HubSpot returns 409 (contact already exists): treat as success, still mark `hubspot_pushed = true`
- If HubSpot returns any other error: return 500 to the React app, do NOT mark `hubspot_pushed = true`
- Log every push attempt to the Railway console: signal ID, company, contact email, result

---

## Dashboard Build Phases

These phases follow on from the signal monitor phases (Phases 1–8 above). Build in this exact order:

**Phase 9: Supabase Setup**
1. Create Supabase project (if not already done)
2. Create `signals` table matching the Airtable schema (15 fields + `hubspot_pushed` boolean + `status` field)
3. Enable RLS on signals table
4. Create RLS policy: service-role key can read/write, authenticated users cannot read directly
5. Create Supabase Auth users for David, Zack, Andrew, Cole
6. Test: verify authenticated user CANNOT query signals table directly from browser
7. Test: verify service-role key CAN query signals table from Node.js

**DO NOT move to Phase 10 until Supabase RLS is confirmed working.**

**Phase 10: Express API**
1. Build `server/server.js` (Express entry point, port 4000)
2. Build `server/lib/supabase.js` (service-role client)
3. Build `server/routes/signals.js`:
   - `GET /api/signals` — fetch all signals, sorted by date_detected desc
   - `GET /api/signals/:id` — fetch single signal by ID
   - `PATCH /api/signals/:id/status` — update status field
4. Test each route with curl or Postman before touching React
5. Add `console.log` at start and end of every route handler

**DO NOT move to Phase 11 until all 3 API routes return correct data.**

**Phase 11: React Auth**
1. Create `starfish-dashboard/` Vite project
2. Install dependencies: `@supabase/supabase-js`, `react-router-dom`, `axios`, `tailwindcss`
3. Configure Tailwind with Starfish brand colors
4. Build `src/lib/supabase.js` (anon key browser client)
5. Build `Login.jsx` — email + password form, Supabase signInWithPassword
6. Build `ProtectedRoute.jsx` — session check, redirect to /login if no session
7. Build `App.jsx` — route definitions with ProtectedRoute wrapper
8. Test: login with valid credentials → redirects to /signals
9. Test: no session → redirects to /login
10. Test: session persists after page refresh

**DO NOT move to Phase 12 until auth works end-to-end.**

**Phase 12: Signals Table**
1. Build `src/lib/api.js` (Axios instance, baseURL = Express backend)
2. Build `SignalTypeBadge.jsx` with exact brand colors
3. Build `PriorityBadge.jsx` with 🔴 🟡 ⚪ indicators
4. Build `StatusDropdown.jsx` with 5 status options
5. Build `FilterBar.jsx` — signal type + priority multi-select
6. Build `StatsBar.jsx` — today's counts
7. Build `SignalsTable.jsx` — loads from GET /api/signals, renders all components
8. Test: table loads, badges render correctly, filters work client-side
9. Test: empty state shows correctly when filters match nothing
10. Test: loading skeleton shows while data is fetching

**DO NOT move to Phase 13 until the signals table is fully working.**

**Phase 13: Signal Detail + Status** ✅ BUILT
1. `SignalDetail.jsx` — loads from GET /api/signals/:id via Axios
2. Two-column layout: left column (main content), right sidebar (contact card + actions)
3. Left: company header (name, badges, data pills for industry/revenue/funding, detected date), signal trigger box, Claude brief (teal-tinted, "AI Analysis" label), contact approach, full contact info (raw), source URL, record metadata grid
4. Right: contact card (parsed name/title/email/linkedin from `contact_info` text), separator, StatusDropdown, HubSpotButton, BSI broadcast contacts table (BSI signals only)
5. BSI contacts: fetched via `getBSIBroadcastContacts(companyName)` — sibling Airtable records, sorted by Send Day
6. All sections always visible — show "—" placeholder when data is null (no hidden sections)
7. `navigate(-1)` on "← Back to Signals" to preserve table filter state
8. Skeleton layout during loading, 404 error state with Back button

**Phase 14: HubSpot Integration** ✅ BUILT
1. `server/routes/hubspot.js` — `POST /api/signals/:id/push-to-hubspot`:
   - Fetches signal from **Airtable** (not Supabase) via `getSignalById(id)`
   - Guards: `hubspot_pushed === true` → 409 (already pushed)
   - Parses email from freeform `contact_info` text via `parseContact()` → 422 if no email
   - Calls HubSpot `POST https://api.hubapi.com/crm/v3/objects/contacts` with Bearer token
   - On success (200/201) or HubSpot 409: calls `updateHubspotPushed(id)` → sets `HubSpot Pushed = true` in **Airtable**
   - On other errors: returns error status, does NOT mark pushed
2. `HubSpotButton.jsx` — 4 states: `Push to HubSpot` → `Pushing…` → `Pushed ✓` (green, permanent) | `Retry` (red, retryable)
3. HubSpotButton used in both SignalsTable and SignalDetail
4. `server/lib/airtable.js` additions: `send_day` in mapRecord, `parseContactInfo()`, `getBSIBroadcastContacts()`, `updateHubspotPushed()`

**Phase 14b: Navigation + Layout Shell** ✅ BUILT
1. `src/components/Layout.jsx` — sidebar shell wrapping all authenticated pages via React Router `<Outlet />`
2. 240px deep teal sidebar: "STARFISH" wordmark, "Signal Dashboard" subtitle, Signals nav link with active state, user email + Sign Out at bottom
3. Sign Out: `supabase.auth.signOut()` → `navigate('/login')`
4. Mobile (< 1024px): sidebar collapses to 52px top bar + hamburger → slide-in drawer with dark overlay
5. `App.jsx` updated: ProtectedRoute wraps Layout, `/signals` and `/signals/:id` are child routes. `/` and `/login` outside Layout.

**Phase 14c: Landing Page** ✅ BUILT
1. `src/pages/Home.jsx` — public marketing page at `/`
2. Fixed top nav (`#004b5c`), Hero (full-viewport teal, headline, CTA, stat row, bounce chevron), Signal Types section (6 cards with real `<SignalTypeBadge>`), How It Works (4 steps with arrows), Footer
3. Scroll indicator fades after 100px scroll via `useEffect` + scroll event listener
4. Fully responsive via single `<style>` tag — 3-col/2-col/1-col grid, step arrows hide on mobile

**Phase 14d: Premium Login Page Rebuild** ✅ BUILT
1. `src/pages/Login.jsx` completely rebuilt — two-column layout (40% teal left, 60% white right)
2. Left: wordmark, Inter Light quote, three stats
3. Right: white card — "Welcome back." greeting, email field (Enter → focus password), password field with eye-toggle SVG (position: absolute, 44px padding-right), error mapping to friendly messages, CSS spinner in button during loading, "This is a private system." footer note
4. Mobile: left column `display: none`, card fills screen
5. `index.html` updated to include Inter weight 300 (Light) in Google Fonts import
6. Four Supabase users: david@, zack@, andrew@, cole@starfishco.com

**Phase 14e: Manual Contact Creation (`AddContact.jsx`)** ✅ BUILT
1. Built `src/pages/AddContact.jsx` accessible at `/add-contact` inside the authenticated Layout.
2. Form fields for Company Name, Industry, Signal Type, First Name, Last Name, Title, Email, and LinkedIn URL.
3. Client-side validation: complete names (`isNameComplete`), corporate emails only, and domain validation (`isEmailDomainValid`).
4. Express API integration:
   - `POST /api/contacts/add` inserts record into Airtable `Signals` table with type `Job Change` or specified type.
   - Optional instant HubSpot push calling HubSpot Contacts API and returning clickable CRM link (`hubspotContactUrl`).
5. Added navigation link to sidebar in `Layout.jsx`.

**Phase 14f: Password Recovery Workflow (`ResetPassword.jsx`)** ✅ BUILT
1. Built `src/pages/ResetPassword.jsx` at `/reset-password` (outside authenticated Layout).
2. Intercepts recovery tokens via `RecoveryRedirect` component in `App.jsx` from Supabase Auth URL hash (`#access_token=...&type=recovery`).
3. Validates password confirmation, calls `supabase.auth.updateUser({ password })`, provides confirmation, and redirects to `/login`.

**Phase 14g: Signal Validation & Inline Field Editing** ✅ BUILT
1. Built `GET /api/signals/:id/validate` in `server/routes/hubspot.js` to inspect signal readiness (checks email validity, industry, company name).
2. Integrated Validation Status Banner in `SignalDetail.jsx` warning reps of missing data before pushing to HubSpot.
3. Implemented inline editing in `SignalDetail.jsx` for:
   - `Industry` (calls `PATCH /api/signals/:id/field`)
   - `Acquired Company` (calls `PATCH /api/signals/:id/acquired-company`)
   - `Acquired Company Industry` (calls `PATCH /api/signals/:id/field`)
4. Added individual contact push: Each row in the broadcast contacts table can be individually pushed via `POST /api/signals/:id/push-contact`.
5. Added manual contact editor modal calling `PATCH /api/signals/:id/contact`.

**Phase 14h: Application Error Boundaries & Recovery** ✅ BUILT
1. Built `src/components/ErrorBoundary.jsx` wrapping the router tree in `App.jsx`.
2. Catches unhandled JavaScript rendering exceptions, preventing entire app whiteouts and providing a recovery UI with reload buttons.

**Phase 15: Dashboard Deployment** ✅ LIVE
1. Deployed Express backend to Railway (monorepo root alongside signal monitor pipeline).
2. Environment variables set on Railway: `AIRTABLE_API_KEY`, `AIRTABLE_BASE_ID`, `AIRTABLE_TABLE_NAME`, `HUBSPOT_TOKEN`, `PORT`, `FRONTEND_URL`.
3. Deployed React frontend to Vercel.
4. Environment variables set on Vercel: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_API_URL` (pointing to Railway Express backend).
5. Tested and verified full production flow: `/` landing → `/login` → `/reset-password` → `/signals` → `/signals/:id` (inline edit, individual push) → `/add-contact` → HubSpot push.
6. All 4 users active: David, Zack, Andrew, Cole.

---

## Dashboard Error Handling

**If Express API is unreachable:**
- Show banner: "Unable to connect to server. Please try again."
- Do not crash the React app

**If signal fails to load (`GET /api/signals/:id`):**
- Show: "Signal not found or failed to load."
- Provide back button to return to table

**If status update fails (`PATCH /api/signals/:id/status`):**
- Revert to previous status value in UI
- Show inline: "Failed to save status. Please try again."

**If HubSpot push fails:**
- Show inline: "HubSpot push failed. Try again."
- Re-enable the push button
- Do NOT mark `hubspot_pushed = true`

**If Supabase Auth session expires:**
- Redirect to `/login` silently
- Do not show an error — just ask them to log in again

---

## Dashboard Scope (Current State)

The dashboard has been fully built and deployed with:
- Full Signals Table with client-side filtering (signal type, priority) and sorting
- Signal Detail view with inline field editing (`industry`, `acquired_company`, `acquired_company_industry`), validation status banner, and manual contact editor
- Broadcast Contacts table with individual contact push actions (`/api/signals/:id/push-contact`)
- Manual contact creation via `/add-contact` (`AddContact.jsx`) with instant HubSpot push
- Password recovery via `/reset-password` (`ResetPassword.jsx`)
- Full application ErrorBoundary protection and recovery redirects
- 1-click HubSpot contact & company push

Future enhancements (post-v1):
- Server-side pagination for very large datasets
- Direct email compose within the dashboard
- Self-serve user management UI (currently managed via Supabase dashboard)
- Advanced analytics and conversion charting

---

# Environment Variables Reference

All variables live in `starfish-signal-monitor/.env`. The `.env.example` file lists every variable name with empty or default values and inline comments — treat it as the authoritative annotated reference. This section gives a plain-language explanation of what each group does and what breaks if a value is wrong or missing.

## Signal Source APIs

| Variable | What it does | Breaks if wrong |
|---|---|---|
| `APOLLO_API_KEY` | Apollo People + Company Enrichment | Job Change signals fail; company enrichment skipped |
| `APOLLO_API_URL` | Apollo base URL (`https://api.apollo.io/v1`) | All Apollo calls fail |
| `MEDIASTACK_API_KEY` | MediaStack news/press monitoring | News/Press signals not fetched |
| `MEDIASTACK_API_URL` | MediaStack base URL | All MediaStack calls fail |
| `PDL_API_KEY` | People Data Labs — primary job change source | PDL signals not fetched |
| `PDL_API_URL` | PDL base URL (`https://api.peopledatalabs.com/v5`) | All PDL calls fail |
| `PREDICTLEADS_API_KEY` | PredictLeads M&A/Rebrand events | PredictLeads signals not fetched |
| `PREDICTLEADS_API_TOKEN` | PredictLeads token (second auth header) | All PredictLeads calls fail |
| `PREDICTLEADS_API_URL` | PredictLeads base URL — v3 only | All PredictLeads calls fail |
| `NEWSAPI_API_KEY` | NewsAPI M&A + funding + job change press releases | NewsAPI signals not fetched |
| `NEWSAPI_API_URL` | NewsAPI base URL | All NewsAPI calls fail |
| `CORESIGNAL_API_KEY` | CoreSignal (alternative enrichment source) | Enrichment falls back to other sources |
| `SERPAPI_API_KEY` | SerpAPI Google search fallback for domain discovery | Puppeteer domain fallback fails |

## AI Enrichment

| Variable | What it does | Breaks if wrong |
|---|---|---|
| `CLAUDE_API_KEY` | Anthropic API key for signal enrichment + email generation | Enrichment and Claude emails fail |
| `CLAUDE_API_URL` | Anthropic API base URL | All Claude calls fail |
| `CLAUDE_MODEL` | Model used for enrichment (default: `claude-haiku-4-5-20251001`) | Falls back to default model or fails |
| `CLAUDE_EMAILS_ENABLED` | `true` enables 10-touch Claude email generation. Leave `false` until confirmed working end-to-end | No Claude emails generated when `false` |

## Email Finding

| Variable | What it does | Breaks if wrong |
|---|---|---|
| `HUNTER_API_KEY` | Hunter email-finder, domain-search, and verify | Email enrichment cascade skips Hunter steps |

## Database

| Variable | What it does | Breaks if wrong |
|---|---|---|
| `AIRTABLE_API_KEY` | Airtable personal access token | All Airtable reads/writes fail — pipeline exits at startup |
| `AIRTABLE_BASE_ID` | Airtable base ID (starts with `app...`) | All Airtable reads/writes fail — pipeline exits at startup |
| `AIRTABLE_TABLE_NAME` | Airtable table ID or name for the Signals table | Signals table not found |
| `AIRTABLE_QUEUE_TABLE_ID` | Airtable table ID for the HubSpot Enrollment Queue | Enrollment queue not found; auto-push fails |
| `AIRTABLE_SEC_RUN_LOG_TABLE_ID` | Airtable table ID for the SEC EDGAR Run Log | SEC run log writes fail silently |

## Email / SMTP

| Variable | What it does | Breaks if wrong |
|---|---|---|
| `SMTP_HOST` | SMTP server host (`smtp.gmail.com`) | Email delivery fails |
| `SMTP_PORT` | SMTP port (`465` for SSL, `587` for TLS) | Email delivery fails |
| `SMTP_SECURE` | `true` for SSL (port 465), `false` for TLS (port 587) | Email delivery fails |
| `SMTP_USER` | Gmail account email | Auth fails — pipeline exits at startup |
| `SMTP_PASS` | Gmail app-specific password (not the account password) | Auth fails — pipeline exits at startup |
| `EMAIL_FROM` | Display name + address for outgoing digest emails | Emails sent with blank From |
| `EMAIL_TO_TESTING` | Recipient during development/testing | Digest goes to wrong address |
| `EMAIL_TO_PRODUCTION` | Comma-separated production recipients | Digest goes to wrong addresses |

## Google Sheets

| Variable | What it does | Breaks if wrong |
|---|---|---|
| `GOOGLE_SHEET_ID` | ID of the client-facing Google Sheet (from the URL) | Sheets sync fails; non-critical |
| `GOOGLE_CLIENT_ID` | OAuth2 client ID | Google auth fails |
| `GOOGLE_CLIENT_SECRET` | OAuth2 client secret | Google auth fails |
| `GOOGLE_REFRESH_TOKEN` | OAuth2 offline refresh token. Run `execution/get_refresh_token.js` to regenerate when `invalid_grant` appears | Sheets auth fails. The GCP consent screen is confirmed "In production" — no 7-day expiry. Token only revoked if account loses access. |

## AudienceLab

| Variable | What it does | Breaks if wrong |
|---|---|---|
| `AUDIENCELAB_API_KEY` | AudienceLab API key | Website Visitor + BSI signals not fetched |
| `AUDIENCELAB_SEGMENT_PIXEL` | UUID for the SuperPixel (Website Visitor) segment | Pixel signals not fetched |
| `AUDIENCELAB_SEGMENT_LEADS` | UUID for the Leads (Brand Strategy Intent) segment | BSI signals not fetched |
| `AUDIENCELAB_MAX_LEADS_PER_RUN` | Cap on BSI leads per pipeline run | Unbounded if unset |
| `AUDIENCELAB_MAX_PIXEL_PER_RUN` | Cap on Website Visitor signals per pipeline run | Unbounded if unset |

## Telegram

| Variable | What it does | Breaks if wrong |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | Bot token from @BotFather | Telegram alerts not sent; non-critical |
| `TELEGRAM_CHAT_ID` | Gideon's Telegram chat ID | Alerts go nowhere |

## System / Infrastructure

| Variable | What it does | Breaks if wrong |
|---|---|---|
| `NODE_ENV` | `production` or `testing` | Controls which email list is used |
| `TZ` | Timezone (`America/New_York`) | Date arithmetic wrong; dedup window shifts |
| `CRON_SCHEDULE` | Pipeline cron (`40 6 * * 1,3,4` = 6:40 AM EST Mon/Wed/Thu) | Pipeline runs at wrong time |
| `RAILWAY_VOLUME_MOUNT_PATH` | Path to Railway persistent volume (`/data`). Leave blank locally — falls back to `.tmp/` | PDL and AudienceLab cursors lost on container restart |
| `PUPPETEER_CONCURRENCY` | Chrome browser pool size. Keep at `2` on Railway to limit memory | High values may cause OOM on Railway |
| `SKIP_SHEETS_SYNC` | `true` bypasses Google Sheets sync entirely | Sheets not updated (but email still sends) |

## HubSpot Core

| Variable | What it does | Breaks if wrong |
|---|---|---|
| `HUBSPOT_PRIVATE_APP_TOKEN` | HubSpot Private App token. Scopes needed: contacts read/write, companies read/write, engagements write, associations write | All HubSpot API calls fail |
| `AUTO_PUSH_TO_HUBSPOT` | `true` enables automatic HubSpot push during pipeline. Leave `false` until David/Zack confirm sequences are live | No contacts pushed to HubSpot |

## HubSpot Senders

| Variable | What it does |
|---|---|
| `DAVID_SENDER_EMAIL` | David's sending address (`david@starfishco.com`) |
| `ZACK_SENDER_EMAIL` | Zack's sending address |
| `ANDREW_SENDER_EMAIL` | Andrew Bell's sending address |
| `COLE_SENDER_EMAIL` | Cole Straughn's sending address |
| `DAVID_MEETING_LINK` | David's HubSpot booking link — injected into email CTAs |
| `ZACK_MEETING_LINK` | Zack's booking link |
| `ANDREW_MEETING_LINK` | Andrew's booking link |
| `COLE_MEETING_LINK` | Cole's booking link |
| `DAVID_HUBSPOT_OWNER_ID` | David's numeric HubSpot owner ID (find at Settings → Users → click user → URL) |
| `ZACK_HUBSPOT_OWNER_ID` | Zack's owner ID |
| `ANDREW_HUBSPOT_OWNER_ID` | Andrew Bell's owner ID |
| `COLE_HUBSPOT_OWNER_ID` | Cole Straughn's owner ID |

## HubSpot Sequence IDs — Starfish group

| Variable | Signal type |
|---|---|
| `HS_SEQ_JOB_CHANGE_STARFISH` | Job Change |
| `HS_SEQ_MA_STARFISH` | M&A Activity |
| `HS_SEQ_FUNDING_STARFISH` | Funding |
| `HS_SEQ_NEWS_STARFISH` | News/Press |
| `HS_SEQ_WEBSITE_STARFISH` | Website Visitor |
| `HS_SEQ_BSI_STARFISH` | Brand Strategy Intent |
| `HS_SEQ_REBRAND_STARFISH` | Rebrand (`310220684`) |

## HubSpot Sequence IDs — Claude group

| Variable | Signal type |
|---|---|
| `HS_SEQ_JOB_CHANGE_CLAUDE` | Job Change |
| `HS_SEQ_MA_CLAUDE` | M&A Activity |
| `HS_SEQ_FUNDING_CLAUDE` | Funding |
| `HS_SEQ_NEWS_CLAUDE` | News/Press |
| `HS_SEQ_WEBSITE_CLAUDE` | Website Visitor |
| `HS_SEQ_BSI_CLAUDE` | Brand Strategy Intent |
| `HS_SEQ_REBRAND_CLAUDE` | Rebrand (`310704131`) |

## HubSpot Enrollment Queue

| Variable | What it does | Breaks if wrong |
|---|---|---|
| `LAUNCH_DATE` | Soft-launch date (`YYYY-MM-DD`). Controls throttle: Week 1 = 50/day, Week 2 = 300/day, Week 3+ = 900/day | Wrong throttle tier applied |
| `DAILY_ENROLLMENT_CAP` | Max enrollments per queue run (production default: `900`) | Runaway enrollment if too high |
| `AUTO_ENROLL_TO_SEQUENCE` | Permanently `false`. Never set to `true` — enrollments go through the gate instead | Setting `true` bypasses the gate |
| `ENROLLMENT_CRON_SCHEDULE` | Queue cron (`0 8 * * 2,3,4` = 8:00 AM EST Tue/Wed/Thu) | Queue runs at wrong time |

## HubSpot Enrollment Gate (Prompt 53)

| Variable | What it does | Breaks if wrong |
|---|---|---|
| `HS_GATE_MODE` | `off` = gate does nothing (safe default). `log` = reads and logs, zero writes. `on` = full gate live | Wrong mode allows or blocks all enrollment |
| `HS_ENROLL_PAUSE` | Emergency pause. Anything except `false`, `0`, `no`, or empty pauses enrollment. A typo pauses — it never accidentally un-pauses | Setting `true` during a live run stops all enrollment |
| `HS_GATE_RUN_MAX` | Max contacts released per queue run. Default `10` for first run, `50` for production | Too high = runaway enrollment |
| `HS_GATE_BREAKER_READY_MAX` | Circuit breaker threshold. If this many contacts are stuck as `ready`, the gate blocks releases (workflow may be down). Default `100` | Too low = false positives; too high = misses real outages |
| `HS_ENROLL_STATUS_PROP` | HubSpot internal name of the enrollment status property. Must be `signal_enroll_status` — do not change | Wrong name = gate reads/writes the wrong property |
| `HS_DAILY_ENROLL_CAP` | Monitor warning threshold (enrollments today vs. cap × 1.2). Set to `HS_GATE_RUN_MAX × runs_per_day`. `0` = skip the check | Stale check if set too low |
| `HS_MONITOR_STALE_READY_HOURS` | Warn if a contact stays `ready` longer than this many hours (default `24`) | Missed stuck contacts |
| `HS_MONITOR_STALE_WORKFLOW_DAYS` | Warn if a contact stays `in_workflow` longer than this many days (default `14`) | Missed stuck contacts |

## Signal Type Sequences — IPO, PE Acquisition, Competitive Arena

| Variable | What it does |
|---|---|
| `IPO_STARFISH_SEQ_ID` | IPO sequence — Andrew is sender |
| `IPO_CLAUDE_SEQ_ID` | IPO Claude sequence — Andrew is sender |
| `PE_ACQUISITION_STARFISH_SEQ_ID` | PE Acquisition sequence — David is sender |
| `PE_ACQUISITION_CLAUDE_SEQ_ID` | PE Acquisition Claude sequence — David is sender |
| `COMPETITIVE_ARENA_STARFISH_SEQ_ID` | Competitive Arena sequence — Cole only |
| `COMPETITIVE_ARENA_CLAUDE_SEQ_ID` | Competitive Arena Claude sequence — Cole only |

## Competitive Arena Configuration

| Variable | What it does | Default |
|---|---|---|
| `CA_MODE` | `off` = disabled. `shadow` = save to Airtable for review, no Apollo/HubSpot. `live` = full pipeline | `shadow` until Zack/Cole confirm |
| `CA_SENDER_MODE` | `cole_only` or `round_robin` | `cole_only` |
| `CA_MAX_MODEL_CALLS` | Max Claude calls per run (guards API spend) | `30` |
| `CA_MAX_PER_RUN` | Max CA signals per run | `20` |
| `CA_REVENUE_FLOOR` | Minimum estimated revenue to qualify. `0` = disabled | `0` until Zack confirms floor |

## SEC EDGAR

| Variable | What it does | Breaks if wrong |
|---|---|---|
| `SEC_EDGAR_USER_AGENT` | Required User-Agent for all EDGAR API requests (SEC policy). Format: `App Name contact@email.com` | All EDGAR requests rejected with 403 |
| `SEC_BACKFILL_FROM` | Optional past date (`YYYY-MM-DD`) for first-run backfill. Leave blank for normal operation (last 3 days rolling) | First run misses historical filings |
| `AIRTABLE_SEC_RUN_LOG_TABLE_ID` | Airtable table ID for the SEC Run Log (separate from Signals table) | SEC run logs not saved |

## Manual Outreach Import (Prompt 54)

| Variable | What it does | Notes |
|---|---|---|
| `MANUAL_SHEET_ID` | Google Sheet ID of the Manual Outreach list (Cole/Andrew populate this) | Get from the sheet URL between `/d/` and `/edit` |
| `MANUAL_SHEET_RANGE` | Sheet range including tab name. Use outer double quotes when the tab name has spaces: `"'as of 5.11'!A:H"` | Tab name must match exactly. Sheet must be a Google Sheet, not .xlsx |

The sheet must have an **Email** column (any of: `Email`, `Email Address`, `Company Email`) and a **Contact Owner** column (`Cole` or `Andrew` as first word). Run `node scripts/sync_manual_outreach.js` for a dry run, then `--confirm` to apply. Safe to re-run — idempotent.

## OOO Re-enrollment (Prompt 54)

| Variable | What it does | Default |
|---|---|---|
| `OOO_SHEET_ID` | Google Sheet ID of the Out-of-Office list | — |
| `OOO_SHEET_RANGE` | Sheet range. Same quoting rules as `MANUAL_SHEET_RANGE` | `"'Sheet1'!A:H"` |
| `OOO_WAIT_DAYS` | Days to wait after first seeing someone on the OOO sheet before re-enrolling them | `14` |
| `OOO_MAX_REENROLL` | Max times one person can be re-enrolled through the OOO script | `2` |
| `OOO_DAILY_MAX` | Max contacts released per OOO run (counts toward sequence sending limits) | `25` |
| `OOO_ALLOW_LEGACY` | `true` to re-enroll contacts with `signal_enroll_status = legacy`. Requires Zack's approval first. | `false` |

The HubSpot workflow's Re-enroll switch must be **ON** for OOO re-enrollment to work. The gate (`HS_GATE_MODE`, `HS_ENROLL_PAUSE`) still controls everything — OOO respects both. Run `node scripts/sync_ooo.js` for a dry run, then `--confirm` to apply.
