# Starfish Signal Monitor — Handover Runbook

**Prepared by:** Gideon Awotuyi  
**Handover period:** 2026-11-06 to 2026-11-19  
**Contact after handover:** awotuyitobiloba@gmail.com

---

## What this document covers

1. How to pause and resume the system safely
2. The enrollment gate (Prompt 53) — what it does and how to operate it
3. Manual Outreach import (Prompt 54) — daily sync from Cole/Andrew's sheet
4. OOO re-enrollment (Prompt 54) — automatic re-enrollment after out-of-office
5. Rollback procedures for each feature
6. Known manual tasks still outstanding

---

## 1. Pausing the system

There are two independent things that run on Railway cron:

| Service | Cron | What it does |
|---------|------|--------------|
| Signal Monitor | Mon/Wed/Fri 5 AM EST | Fetches signals, saves to Airtable, sends email |
| Enrollment Queue | Tue/Wed/Thu 8 AM EST (after monitor) | Pushes contacts into HubSpot sequences |

**To pause cleanly:**

1. Set `HS_ENROLL_PAUSE=true` in Railway env vars — the queue will read it and stop releasing contacts before touching HubSpot. Set this first, before anything else.
2. Turn the HubSpot workflow **OFF** — contacts already `in_workflow` are sitting in delay steps and will not advance until it is back on.
3. Optionally disable the Railway cron services if you want to stop the pipeline fetches too.

**The enrollment pause is fail-closed:** any value other than `false`, `0`, `no`, or empty pauses enrollment. A typo pauses; it never accidentally un-pauses.

**To resume:**

1. Confirm `HS_GATE_MODE=on` and `HS_ENROLL_PAUSE=false` in Railway.
2. Turn the HubSpot workflow back **ON**.
3. Before resuming, check how many contacts are `ready` — if many accumulated during the pause, they will all fire at once. Consider lowering `HS_GATE_RUN_MAX` for the first run (e.g. `10`), then raising it back.

---

## 2. Enrollment Gate (Prompt 53)

### What it does

Tracks each contact's enrollment state on the contact record itself (HubSpot property: `signal_enroll_status`), so that deleting or cloning the HubSpot workflow never causes duplicate sends.

### The six status values

| Status | Meaning | Who sets it |
|--------|---------|-------------|
| `ready` | New contact — release to workflow now | Pipeline only |
| `in_workflow` | Workflow picked it up; in delay steps | HubSpot workflow (first action) |
| `enrolled` | Placed in a sequence | HubSpot workflow; pipeline after direct enrollment |
| `no_route` | Reached an End branch with no sequence | HubSpot workflow (before every End action) |
| `legacy` | Existed before Oct 22, 2026. Never auto-enroll. | 53B backfill script (one-time) |
| `skip` | Suppression list or manual outreach. Never enroll. | Pipeline / manual outreach import |

**Protected statuses:** `in_workflow`, `enrolled`, `no_route`, `legacy`, `skip` — the pipeline never overwrites these. Only `ready` and empty are writable by the queue.

### Key env vars

```
HS_GATE_MODE=on         # off = queue does nothing | log = reads/logs only | on = full gate
HS_ENROLL_PAUSE=false   # true = paused (fail-closed — typo pauses)
HS_GATE_RUN_MAX=300     # max contacts released per queue run
HS_GATE_BREAKER_READY_MAX=100   # circuit breaker: block if this many are stuck as 'ready'
HS_ENROLL_STATUS_PROP=signal_enroll_status
```

### Circuit breaker

If more than `HS_GATE_BREAKER_READY_MAX` contacts are stuck as `ready` (meaning the HubSpot workflow is probably down), the queue stops releasing new contacts. It does **not** stop the OOO script from stamping `ooo_added_date` — only releases are blocked.

To reset: fix the HubSpot workflow, verify contacts are flowing through, then lower the `ready` count below the threshold.

### Monitoring

`scripts/gate_monitor.js` runs daily and sends a Telegram alert with counts by status. Check this every morning during the first few weeks.

---

## 3. Manual Outreach Import

### What it does

Cole and Andrew maintain a Google Sheet of contacts they want to handle personally. The import script reads this sheet daily and marks each contact in HubSpot as `manual_outreach=true` + `signal_enroll_status=skip`. The pipeline will never auto-enroll a contact with `skip` status.

### How Cole/Andrew use it

They add a row (Email, Owner) to the sheet. The import runs automatically. The contact becomes `skip` in HubSpot within 24 hours. No further action needed.

### Contacts already in a sequence

The script **cannot remove contacts from an ongoing sequence**. If a contact is already `in_workflow` or `enrolled`, the script flags them in the daily report (`scripts/manual_outreach_report.json`). A human must manually unenroll them in HubSpot.

### Running the script

```bash
# Dry run — reads only, writes one local report
node scripts/sync_manual_outreach.js

# Apply — writes to HubSpot
node scripts/sync_manual_outreach.js --confirm
```

Re-run as many times as needed — it is idempotent (a contact already `skip` stays `skip`, and is not touched again).

### To allow a contact to be emailed again

Set `signal_enroll_status` to empty in HubSpot and untick `manual_outreach`. They will then be treated like a brand-new contact. **Removing the row from the sheet does nothing on its own** — only HubSpot matters.

### Env vars required

```
MANUAL_SHEET_ID=      # Google Sheet ID (from the URL)
MANUAL_SHEET_RANGE=   # e.g. 'as of 5.11'!A:H
```

Plus Google auth (see Section 6 below).

---

## 4. OOO Re-enrollment

### What it does

People on the OOO sheet are re-enrolled in the sequence after they return from out-of-office. The script stamps `ooo_added_date` on first sight, then sets `signal_enroll_status=ready` once `OOO_WAIT_DAYS` have passed. The contact goes through the workflow from Email 1 again (there is no mid-sequence restart). Maximum re-enrollments per person: `OOO_MAX_REENROLL`.

### Running the script

```bash
# Dry run — reads only
node scripts/sync_ooo.js

# Apply — stamps dates and releases due contacts
node scripts/sync_ooo.js --confirm
```

The script respects `HS_GATE_MODE` and `HS_ENROLL_PAUSE`. If the gate is not `on` or enrollment is paused, nothing is released. Date-stamping still happens even when the circuit breaker is tripped (so the wait clock starts).

**Run schedule:** Tue/Wed/Thu only, after the enrollment queue — same days as the queue. Add to Railway cron after the queue service.

### Workflow Re-enroll

For OOO re-enrollment to work, the HubSpot workflow's Re-enroll switch must be **ON**. This was confirmed a safe change — `signal_enroll_status` is the real guard. The workflow's re-enroll setting only decides whether HubSpot will accept the contact; the gate still controls when and whether `ready` is set.

**If you abandon OOO re-enrollment:** turn Re-enroll back OFF on the workflow. Check the workflow's "review and turn on" screen — the number shown as ready must equal zero before you turn it off, or contacts will fire unexpectedly.

### Env vars required

```
OOO_SHEET_ID=         # Google Sheet ID
OOO_SHEET_RANGE=      # e.g. 'Sheet1'!A:H
OOO_WAIT_DAYS=14      # days to wait before re-enrolling
OOO_MAX_REENROLL=2    # max re-enrollments per person
OOO_DAILY_MAX=25      # max releases per run
OOO_ALLOW_LEGACY=false  # do not release legacy contacts without Zack's sign-off
```

---

## 5. Rollback procedures

### Manual Outreach

Nothing is emailed by the import script. To undo:
- Go to HubSpot, filter `manual_outreach = true`
- For the contacts you want back: clear the `manual_outreach` checkbox and clear `signal_enroll_status`
- They will be treated as new contacts on the next pipeline run

### OOO Re-enrollment

- Stop the cron service on Railway
- Turn Re-enroll **OFF** on the HubSpot workflow
- Contacts already set to `ready` will still enter the workflow on the next run — to stop them, set their `signal_enroll_status` to `skip` before the workflow picks them up

### Enrollment Gate — emergency stop

1. `HS_ENROLL_PAUSE=true` in Railway (takes effect on next run — no restart needed)
2. Turn HubSpot workflow OFF
3. Contacts mid-sequence: they stay paused in delay steps until the workflow is turned back on

### Enrollment Gate — wrong contacts enrolled

If the wrong contacts got into sequences:
1. Pause (steps above)
2. In HubSpot, filter `signal_enroll_status=in_workflow` — these are sitting in delay steps
3. For each: manually unenroll from the sequence, set status back to `legacy` or `skip`
4. Work with Zack before resuming

---

## 6. Google Sheets authentication

Both `sync_manual_outreach.js` and `sync_ooo.js` read Google Sheets. The auth is handled by `lib/sheetsClient.js` which supports two paths:

**OAuth2 (current — Gideon's account):**
```
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REFRESH_TOKEN=
```
The GCP consent screen is confirmed "In production", so tokens do not expire on a 7-day timer. Tokens can still be revoked if Gideon's Google account loses access or is deactivated. If you see `invalid_grant`, run `execution/get_refresh_token.js` to regenerate. After handover, migrate to a service account so there is no dependency on Gideon's account.

**Service account (recommended after handover — Starfish-owned, never expires):**
```
GOOGLE_SERVICE_ACCOUNT_JSON={"type":"service_account","project_id":...}
```
Create at: Google Cloud Console → IAM → Service Accounts. Grant the account Viewer access to both sheets. The script auto-detects which credentials are present.

---

## 7. Outstanding manual tasks

These are not done in code — someone needs to complete them before specific features go live:

| Task | Needed for | Who |
|------|-----------|-----|
| Create `manual_outreach` HubSpot property (checkbox) | Manual Outreach import | Gideon / Zack |
| Create `ooo_added_date` HubSpot property (date picker) | OOO re-enrollment | Gideon / Zack |
| Create `ooo_reenroll_count` HubSpot property (number) | OOO re-enrollment | Gideon / Zack |
| Convert Manual Outreach xlsx → Google Sheets; add Owner column | Manual Outreach import | Cole / Andrew |
| Set Railway vars: `MANUAL_SHEET_ID`, `MANUAL_SHEET_RANGE`, `OOO_SHEET_ID`, `OOO_SHEET_RANGE`, `OOO_WAIT_DAYS`, `OOO_MAX_REENROLL`, `OOO_DAILY_MAX`, `OOO_ALLOW_LEGACY` | Both Prompt 54 scripts | Gideon / DevOps |
| Migrate Google Sheets auth from OAuth2 to service account | Long-term stability | Whoever takes over |
| Confirm real IPO and Competitive Arena sequence IDs from Zack/Cole (env vars: `IPO_STARFISH_SEQ_ID`, `IPO_CLAUDE_SEQ_ID`, `COMPETITIVE_ARENA_STARFISH_SEQ_ID`, `COMPETITIVE_ARENA_CLAUDE_SEQ_ID`) | IPO + CA pipelines | Zack / Cole |
| Set `CA_MODE=live` after CA sequences are confirmed | CA pipeline | Zack / Cole |
| Create Airtable SEC Run Log table (separate from Signals) | SEC EDGAR pipeline | Gideon / Zack |
| Release D3/D4 contact batches (Zack approval required per batch) | Backlog contacts never enrolled | Zack |

---

## 8. Where things are

| Item | Location |
|------|---------|
| Main pipeline | `starfish-signal-monitor/execution/main.js` |
| HubSpot push | `starfish-signal-monitor/hubspot/pushSignalToHubSpot.js` |
| Enrollment gate | `starfish-signal-monitor/hubspot/enrollmentGate.js` |
| Manual outreach import | `starfish-signal-monitor/scripts/sync_manual_outreach.js` |
| OOO re-enrollment | `starfish-signal-monitor/scripts/sync_ooo.js` |
| Backfill (legacy stamp) | `starfish-signal-monitor/scripts/backfill_enroll_status_apply.cjs` |
| Gate monitor | `starfish-signal-monitor/scripts/gate_monitor.js` |
| Dashboard | `starfish-dashboard/` |
| Workflow specs | `starfish-signal-monitor/instructions/` |
| Env var reference | `starfish-signal-monitor/.env.example` |
| All tests (Prompt 54) | `starfish-signal-monitor/test_prompt54.js` |

---

## 9. Contacts

| Person | Role |
|--------|------|
| Zack Kessler | Client — decisions on go-live, sequence strategy, enrollment caps |
| Cole | Sales / sends to CA contacts |
| Andrew | Sales / sends to IPO contacts + BSI |
| David Kessler | Client — PE acquisition sequences |
| Gideon Awotuyi | Original developer (awotuyitobiloba@gmail.com) |
