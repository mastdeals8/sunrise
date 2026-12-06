# Project memory

## Product intent & audience

- Sunrise Media ERP: internal operations app for managing estimates, invoices, payments, and WCC workflows; users are company staff with company-level access controls.
- Estimate ↔ invoice linkage is central: invoices can reference a linked estimate (e.g. invoice `26-27/SM/173` ↔ estimate `SM/E/26-27/258`).
- Real operational data lives in connected Supabase; verification against actual rows is expected for feature work.
- Projects can have one or many applicable stores; some store rows may lack a store code entirely (e.g. store 555 "Ssl-City Centre Raipur", `store_code` null).
- Projects may have many stores with only a subset outstation (e.g. estimate 215 / SM/E/26-27/264: 14 stores, 3 outstation).

## Brand personality & voice

- Confirmation dialogs use plain, task-oriented questions (e.g. "Have you downloaded and emailed this invoice packet to the customer?") and explain consequences of the action.
- Success feedback is brief and inline ("Submitted ✓"); batch operations report a result summary (succeeded / skipped / failed with reasons per estimate number).
- Status badges use compact combined labels (e.g. `Inv Ready · TP Pending`) so the Estimate Register stays scannable; tooltips explain counts ("pending for 3 of 3 outstation stores").

## Visual design & UX direction

- shadcn/ui components with Tailwind; action buttons live in grouped action panels/rows on page-level builders; bulk actions sit in the Estimate Register selection toolbar alongside PDF export buttons.
- Purple = "Submitted" state (Estimate Summary, Invoice Packet Builder, and now bulk "Mark as Submitted" toolbar button); already-submitted items show a static purple badge, not a button.
- Destructive/irreversible-feeling actions always require a confirmation dialog first; disabled states get explanatory tooltips.
- Long-running bulk operations: show progress counter ("Submitting 2/5…"), disable the button while running to prevent duplicate submits, refresh the list and clear selection on completion.
- Combined readiness badges: amber/orange for `Inv Ready · TP Pending`, green for `Inv Ready`; incomplete invoice requirements keep the existing status display.
- Form dropdowns must never use possibly-empty values as option values (empty string collides with the placeholder); use a guaranteed non-empty key with fallbacks (store ID fallback for code-less stores).

## Decisions, constraints & rationale

- Estimate submission is a single shared workflow: reuse `submitEstimate(token, estimateId)` everywhere — single and bulk paths alike; never create parallel submission paths, new statuses, or schema changes. Submission sets estimate status to `archived` (= Submitted) and marks linked invoices `submitted`; single-estimate flow requires an invoice to exist first.
- Bulk "Mark as Submitted" processes selected estimates sequentially (not parallel) since submission writes related records; already-Submitted estimates and estimates without an invoice are skipped with reasons; failures don't abort the batch.
- Transport receipt requirements apply only to ABLBL projects with outstation transport per store; a receipt counts complete only when tagged to the relevant store (single-store projects accept an untagged one) — never raw file counts.
- Combined "Inv Ready · TP Pending" status is fully derived at display time in `shared/combinedReadiness.ts`; Estimate Register and Project Workspace share the same evaluator.
- Transport compliance evaluator (`shared/transportCompliance.ts`) matches receipts by store ID or store code; one receipt satisfies only its own store in multi-store projects; general project documents never count as receipts.
- Transport-receipt upload fix (estimate 215, doc 2367): per-receipt store dropdown in the upload queue (auto-assign only when exactly one store, including code-less via ID fallback); upload blocked until every receipt is assigned; store code AND store ID persisted in metadata; storage paths tolerate missing codes. Already-uploaded untagged receipts get a "No store assigned" badge + "Assign store" dialog — no fake records, no schema changes.
- Store-assignment validation in the WCC and transport-receipt upload flows must never be bypassed; no upload without a valid store association.
- Estimate/invoice/payment/WCC logic and DB schema are frozen without explicit instruction; changes stay minimal, no unrelated refactors, no migrations, no new persisted status fields.

## Open questions & assumptions

- Pending user browser test: bulk "Mark as Submitted" in Estimate Register on a mixed selection (eligible + already-submitted + no-invoice) — confirm skip reasons, progress, refresh, and summary. Not browser-verified yet.
- Pending user browser test: on SM/E/26-27/264 Documents tab, "Assign store" on `image.png` (doc 2367) → pick a store → pending count drops 3→2 immediately without reload; then repeat to reach 0 Pending / green badge. Not yet browser-verified.
- Regression scenarios not browser-tested: single-outstation-store project, NULL `store_code` store upload, project with no transport requirement, legacy correctly tagged receipts (logic/data-inspected only).
- Whether other views showing "Invoice Ready" badges (beyond register and workspace) should adopt the combined status is undecided.
- Whether invoice lists should expose submission actions is undecided.