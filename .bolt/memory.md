# Project memory

## Product intent & audience

- Sunrise Media ERP: internal operations app for managing estimates, invoices, payments, and WCC workflows; users are company staff with company-level access controls.
- Estimate ↔ invoice linkage is central: invoices can reference a linked estimate (e.g. invoice `26-27/SM/173` ↔ estimate `SM/E/26-27/258`).
- Real operational data lives in connected Supabase; verification against actual rows (e.g. estimates 225–228, SM/E/26-27/266–269) is expected for feature work.

## Brand personality & voice

- Confirmation dialogs use plain, task-oriented questions (e.g. "Have you downloaded and emailed this invoice packet to the customer?").
- Success feedback is brief and inline ("Submitted ✓").
- Status badges use compact combined labels (e.g. `Inv Ready · TP Pending`) so the Estimate Register stays scannable; tooltips explain counts ("pending for 3 of 3 outstation stores").

## Visual design & UX direction

- shadcn/ui components with Tailwind; action buttons live in grouped action panels/rows on page-level builders.
- Purple = "Submitted" state (Estimate Summary and Invoice Packet Builder); already-submitted items show a static purple badge, not a button.
- Destructive/irreversible-feeling actions always require a confirmation dialog first; disabled states get explanatory tooltips.
- Combined readiness badges: amber/orange for `Inv Ready · TP Pending` (transport receipts outstanding), green for `Inv Ready`; incomplete invoice requirements keep the existing status display.
- Register status column lazily loads only the extra data (item lines, transport receipt metadata) it needs, keeping the register fast.

## Decisions, constraints & rationale

- Estimate submission is a single shared workflow: reuse `submitEstimate(token, estimateId)` everywhere; never create parallel submission paths, new statuses, or schema changes.
- Submission updates only the linked estimate (linked invoices as side effect); invoice packet generation/download never changes status implicitly.
- Duplicate submissions prevented via UI state; refetch relevant queries after submission so registers update without manual reload; JWT bearer-token API pattern established.
- Transport receipt requirements apply only to ABLBL projects with outstation transport per store; a receipt counts complete only when tagged to the relevant store (single-store projects accept an untagged one) — never raw file counts.
- Combined "Inv Ready · TP Pending" status is fully derived at display time in `shared/combinedReadiness.ts` — no new persisted status, no DB changes; Estimate Register and Project Workspace share the same evaluator so statuses always agree.
- Estimate/invoice/payment/WCC logic and DB schema are frozen without explicit instruction; changes must stay minimal, no unrelated refactors (combined-status work deliberately left invoice readiness rules, billing permissions, and transport requirements untouched).

## Open questions & assumptions

- Case 2 (status flipping to green after uploading receipts) was verified via logic/data inspection, not in-browser; user was asked to eyeball estimate 269 in register + workspace.
- Multi-store projects require per-store receipt tagging; single-store untagged receipts count — confirm this matches business expectations across edge cases.
- Whether other views showing "Invoice Ready" badges (beyond register and workspace) should adopt the combined status is undecided.
- Prior: assumed estimate-register refetch is covered by invalidating/refetching invoice/estimate queries; untested for invoices with no linked estimate beyond the disabled/tooltip path; whether invoice lists should expose submission actions is undecided.