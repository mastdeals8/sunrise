# Project memory

## Product intent & audience

- Sunrise Media ERP: internal operations app for managing estimates, invoices, payments, and WCC workflows; users are company staff with company-level access controls.
- Estimate ↔ invoice linkage is central: invoices can reference a linked estimate (e.g. invoice `26-27/SM/173` ↔ estimate `SM/E/26-27/258`).
- Real operational data lives in connected Supabase; verification against actual rows (e.g. estimates 225–228, 220, 266–269) is expected for feature work.
- Projects can have one or many applicable stores; some store rows may lack a store code entirely (e.g. store 555 "Ssl-City Centre Raipur", `store_code` null).

## Brand personality & voice

- Confirmation dialogs use plain, task-oriented questions (e.g. "Have you downloaded and emailed this invoice packet to the customer?").
- Success feedback is brief and inline ("Submitted ✓").
- Status badges use compact combined labels (e.g. `Inv Ready · TP Pending`) so the Estimate Register stays scannable; tooltips explain counts ("pending for 3 of 3 outstation stores").

## Visual design & UX direction

- shadcn/ui components with Tailwind; action buttons live in grouped action panels/rows on page-level builders.
- Purple = "Submitted" state (Estimate Summary and Invoice Packet Builder); already-submitted items show a static purple badge, not a button.
- Destructive/irreversible-feeling actions always require a confirmation dialog first; disabled states get explanatory tooltips.
- Combined readiness badges: amber/orange for `Inv Ready · TP Pending`, green for `Inv Ready`; incomplete invoice requirements keep the existing status display.
- Register status column lazily loads only the extra data it needs (item lines, transport receipt metadata).
- Form dropdowns must never use possibly-empty values as option values (empty string collides with the placeholder); use a guaranteed non-empty key with fallbacks.

## Decisions, constraints & rationale

- Estimate submission is a single shared workflow: reuse `submitEstimate(token, estimateId)` everywhere; never create parallel submission paths, new statuses, or schema changes.
- Submission updates only the linked estimate (linked invoices as side effect); invoice packet generation/download never changes status implicitly.
- Duplicate submissions prevented via UI state; refetch relevant queries after submission; JWT bearer-token API pattern established.
- Transport receipt requirements apply only to ABLBL projects with outstation transport per store; a receipt counts complete only when tagged to the relevant store (single-store projects accept an untagged one) — never raw file counts.
- Combined "Inv Ready · TP Pending" status is fully derived at display time in `shared/combinedReadiness.ts` — no persisted status; Estimate Register and Project Workspace share the same evaluator.
- WCC signed-upload fix (root cause: dropdown option values keyed on store code, which can be null/empty): options now keyed on store code falling back to store DB ID; workspace passes store IDs into the modal. Upload persists the real store code plus store ID in document metadata (same identifier receipt-matching reads) so code-less stores still link correctly; storage folder path handles missing codes.
- Single-applicable-store projects auto-assign the store to newly selected WCC files; multi-store projects keep manual per-file selection.
- Store-assignment validation in the WCC upload flow must never be bypassed; no upload without a valid store association.
- Estimate/invoice/payment/WCC logic and DB schema are frozen without explicit instruction; changes stay minimal, no unrelated refactors.

## Open questions & assumptions

- WCC fix verified via type check, production build, and DB-row tracing only — user asked to live-test selection + upload on SM/E/26-27/220 (store should pre-select, Upload enabled after adding "Cancel CHQ.JPG").
- Whether other stores with null codes exist beyond store 555 is unknown; fix handles them generically.
- Case 2 (status flipping to green after uploading receipts) was verified via logic/data inspection, not in-browser.
- Whether other views showing "Invoice Ready" badges (beyond register and workspace) should adopt the combined status is undecided.
- Prior: assumed estimate-register refetch is covered by invalidating/refetching invoice/estimate queries; untested for invoices with no linked estimate beyond the disabled/tooltip path; whether invoice lists should expose submission actions is undecided.