# Decisions & Investigation Notes

## 1. Dana's first bug: cause and confirmation

Three concurrency bugs in `src/routes/study.js` and `src/lib/processes.js` caused over-quota completions, double payments/charges, and balance drift:

1. **Check-then-act race on `response.status`:** `POST /api/hooks/survey-complete` checked `response.status === "completed"`, awaited `fraud.check()` (10–30 ms), and then saved `response.status = "completed"`. Concurrent retries passed the check and ran `completeResponse` twice.
2. **Non-atomic quota and `completedCount`:** `completeResponse` incremented `study.completedCount` in memory and called `study.save()` without a transaction or conditional filter, losing increments and exceeding `quota`.
3. **Non-atomic wallet/balance updates:** `payParticipant` and `chargeResearcher` used `findById` + arithmetic + `.save()` before `LedgerEntry.create()`, losing concurrent updates while still writing all ledger entries.

**Confirmation:** `data/seed.ndjson.gz` contained duplicate `payout`/`charge` entries ~40 ms apart on the same response. `npm run replay` reproduced over-quota completions on the original code; after wrapping `completeResponse` in a MongoDB transaction with atomic `findOneAndUpdate` guards and `$inc`, `npm run replay` stopped at exact `40/40` completes with 0 duplicate ledger entries and exact balance.

## 2. Existing data findings and remediation

Auditing `data/seed.ndjson.gz` (`scripts/audit-data.js`) found:

- **Dana (`dev-token-dana`):**
  - *"Checkout redesign — round 2"*: `quota: 50`, `completedCount: 50`, **53** completed responses, **55** `payout`/`charge` entries (`Jonas Meyer` and `Elena Larsen` paid 1500¢ twice; Dana charged 1680¢ twice).
  - *"Pricing page card sort"*: **32** completes vs `quota: 30` (`completedCount: 30`).
  - *"Search filters survey #7"*: `completedCount: 21` vs **20** completes (`Felix Okafor` paid/charged twice).
  - *"Team invites concept test #3"*: `completedCount: 15` vs **14** completes (`Ravi Okafor` paid/charged twice).
  - *"Mobile nav tree test #12"*: `Jonas Castillo` paid/charged twice (300¢/350¢).
  - `balanceCents` is `2501680` vs ledger sum `2500000` (+1680¢ from one lost deduction).
- **Other accounts:** Ben Okafor's *"Onboarding diary — week 1"* has **21/20** completes; *"Help centre survey #4"* paid/charged `Priya Moreau` twice (wallet 0¢). Four participants (`Jonas Tanaka`, `Mateo Lindqvist`, `Sofia Okafor`, `Sofia Kowalski`) have `walletCents` 500¢ below ledger sum.
- **Unbuilt indexes (`OPS-212`):** `src/db.js` sets `autoIndex: false`, leaving schema indexes unbuilt and allowing **7 duplicate `(study, participant)` response pairs**.
- **Security fix:** `GET /api/studies/:id/responses` and `export.csv` used `Study.findById` instead of `loadOwnStudy`, leaking cross-tenant participant data.

**Remediation:** Run `scripts/audit-data.js`, reconcile `completedCount`, `walletCents`, and `balanceCents` to match actual records/ledger sums, credit Dana and Ben for double-charges (and over-quota charges per policy), deduplicate the 7 response pairs and 6 ledger pairs, then build schema indexes via an explicit deploy migration (keeping `autoIndex: false` at startup).

## 3. Dana's second report (`web/`): causes and confirmation

1. **Wrong participants under current title:** `ResponseTable` rendered `study.title` from props while fetching `data.responses` with no `AbortController` or stale-response guard. Because `productionLatency` delays `/responses` by response count, switching from a large study to a small one let the small one resolve first and the slower one overwrite `data.responses` under the new title.
2. **Flickering and high CPU:** `useEffect` called `setInterval(load, 15000)` with no `clearInterval` cleanup, leaking a permanent 15 s poller per clicked study and polling while `document.hidden` was true.

**Confirmation:** Verified directly in `web/src/ResponseTable.jsx` lines 12–31 and `scripts/dev.js` `productionLatency`; fixed via `AbortController`, `epochRef`, `clearInterval` cleanup, `document.hidden` checks, and reading title from `data.study.title` after verifying `data.study._id === studyId`.

## 4. Open question decisions

**Part 2:**
- **Cashed-out participant (`walletCents < payoutCents`):** Claw back full `payoutCents`, allowing `walletCents` to go negative so `walletCents === sum(ledger)` holds and future payouts offset it (payouts service must block cashouts when `walletCents <= 0`).
- **Manually closed study:** Allow rejection and money reversal, but only reopen `closedBy === "quota"` studies (if `closesAt` hasn't passed), keeping `"researcher"`/`"expiry"` closures closed.
- **Rejected participant resubmits:** Refuse `survey-start` and `survey-complete` with `reason: "rejected"`.

**Part 5:**
- **Teammate rejects while dialog is open:** Never close/clear an open dialog on refresh; submitting returns `alreadyrejected`, shows `role="alert"` keeping typed text, and refreshes the study.
- **> `MAX_RESPONSES_PER_PAGE` (500):** Filter status server-side, return full `counts`, and paginate (`Previous`/`Next` when `totalPages > 1`).
- **Open study missing from sidebar list:** `ResponseTable` loads by `studyId` (and URL `?study=...`) independently of sidebar search/page.

## 5. Correction caught during work

Testing index creation on `dev:large` failed with `E11000` on `Response` `{ study: 1, participant: 1 }`, exposing that `autoIndex: false` (`OPS-212`) left unique indexes unbuilt in production; we kept `autoIndex: false`, added `E11000` handling in `/invite`, and added duplicate-response checks to `scripts/audit-data.js`. In `ResponseTable.jsx`, resetting `responsePage` in `useEffect` caused an extra stale-page fetch on tab switches, fixed by keying `pageState` on `studyId:statusFilter`.

## 6. Next steps

1. Run interactive Chrome E2E verification and add Playwright UI tests for `web/`.
2. Monitor `TransientTransactionError` spikes, `E11000` errors, and scheduled `scripts/audit-data.js` invariant checks.
3. Deduplicate legacy production records, run the index migration, and issue Dana's/Ben's credits.
