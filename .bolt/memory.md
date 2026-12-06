# Project memory

## Product intent & audience

- Sunrise Media ERP: internal operations app for managing estimates, invoices, payments, and WCC workflows; users are company staff.
- Estimate ↔ invoice linkage is central (e.g. invoice `26-27/SM/173` ↔ estimate `SM/E/26-27/258`).
- Real operational data lives in connected Supabase; verification against actual rows is expected for feature work.
- Projects may have one or many stores; some rows lack a store code entirely (`store_code` null). Projects may have many stores with only a subset outstation (e.g. estimate 215 / SM/E/26-27/264: 14 stores, 3 outstation — Kolhapur 540KM ₹9,720, Satara 160KM ₹2,880, Baramati 220KM ₹3,960).
- Consolidated transport bills are a real business case: one uploaded receipt can legitimately cover multiple store journeys (e.g. Saniya Transport bill totaling ₹16,560 across 3 destinations).

## Brand personality & voice

- Confirmation dialogs use plain, task-oriented questions and explain consequences.
- Success feedback is brief and inline ("Submitted ✓"); batch operations report per-item summaries (succeeded / skipped / failed with reasons).
- Status badges use compact combined labels (e.g. `Inv Ready · TP Pending`); tooltips explain counts.
- Store badges list covered stores explicitly (e.g. "Rajarampuri, Guruwarpet, MIDC Chowk Baramati (3 stores)").

## Visual design & UX direction

- shadcn/ui + Tailwind; grouped action panels on page-level builders; bulk actions in Estimate Register selection toolbar.
- Purple = "Submitted" state; already-submitted items show a static purple badge, not a button.
- Destructive/irreversible-feeling actions require a confirmation dialog; disabled states get explanatory tooltips.
- Bulk operations: progress counter ("Submitting 2/5…"), disabled button while running, refresh + clear selection on completion.
- Combined readiness badges: amber/orange for `Inv Ready · TP Pending`, green for `Inv Ready`.
- Dropdowns must never use possibly-empty values as option values; use guaranteed non-empty keys (store ID fallback for code-less stores).
- Store assignment uses a checkbox multi-select with "Save Assignment" button, listing ONLY stores with outstanding outstation transport requirements (not all project stores); stores already covered by another receipt are marked "Covered by another receipt".

## Decisions, constraints & rationale

- Estimate submission is a single shared workflow: reuse `submitEstimate(token, estimateId)` everywhere; submission sets estimate status to `archived` (= Submitted) and marks linked invoices `submitted`.
- Transport receipts apply only to ABLBL projects with outstation transport per store; completion is tagged per store, never raw file counts.
- Multi-store receipt association (current model): each receipt may carry `metadata.storeIds` — array of stable store DB IDs (e.g. `[53, 325, 332]`), no schema change. Backward compatible: `store_code` column and `metadata.storeId`/`storeCode`/`storeName` still written/matched when exactly one store is selected; NULL-code stores match by ID. One receipt satisfies only explicitly selected stores; never auto-associate with all stores; no duplicate records/files for multi-store coverage.
- `evaluateTransportCompliance` (`shared/transportCompliance.ts`) recognizes `metadata.storeIds`; single-store-untagged auto-match and legacy matching unchanged. Display derives pending counts at display time; Estimate Register and Project Workspace share the same evaluator.
- Assignment UI/editing allows re-assigning existing receipts (e.g. doc 2367, `store_code: null`, `metadata: {}`) without re-upload; no fake records, no migrations.
- Removing a receipt or one of its store associations recalculates pending counts correctly.
- Upload flow: auto-assign when exactly one outstation store; checkbox selection when multiple; hide assignment UI when no outstation requirements.
- Estimate/invoice/payment/WCC logic and DB schema are frozen without explicit instruction; changes stay minimal, no unrelated refactors, no migrations, no new persisted status fields.

## Open questions & assumptions

- Pending user browser test: multi-store assignment on doc 2367 for SM/E/26-27/264 — tick all 3 checkboxes → 0 Pending; partial (2-store) selection → 1 Pending. Logic/data-verified only (10/10 simulated evaluator checks), not browser-tested.
- Pending user browser test: bulk "Mark as Submitted" on a mixed selection — confirm skip reasons, progress, refresh, summary. Not browser-verified.
- Regression scenarios not browser-tested: single-outstation-store project, NULL `store_code` upload, project with no transport requirement, legacy tagged receipts.
- Whether other views showing "Invoice Ready" badges should adopt the combined status is undecided.
- Whether invoice lists should expose submission actions is undecided.