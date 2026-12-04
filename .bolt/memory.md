# Project memory

## Product intent & audience

- Sunrise Media ERP: internal operations app for managing estimates, invoices, payments, and WCC workflows; users are company staff with company-level access controls.
- Estimate ↔ invoice linkage is central: invoices can reference a linked estimate (e.g. invoice `26-27/SM/173` ↔ estimate `SM/E/26-27/258`).

## Brand personality & voice

- Confirmation dialogs use plain, task-oriented questions (e.g. "Have you downloaded and emailed this invoice packet to the customer?").
- Success feedback is brief and inline ("Submitted ✓").

## Visual design & UX direction

- shadcn/ui components with Tailwind; action buttons live in grouped action panels/rows on page-level builders.
- Purple is the established color for the "Submitted" state/button (used in Estimate Summary and replicated in Invoice Packet Builder); already-submitted items render a static purple "Submitted" badge instead of an actionable button.
- Destructive/irreversible-feeling actions (status submission) always require a confirmation dialog first; disabled states are accompanied by explanatory tooltips.

## Decisions, constraints & rationale

- Estimate submission is a single shared workflow: reuse the existing `submitEstimate(token, estimateId)` API/handler everywhere; never create parallel submission paths, new statuses, or schema changes.
- Submission updates only the linked estimate (and its linked invoices as side effect of the existing handler); invoice packet generation/download never changes status implicitly.
- Duplicate submissions are prevented via UI state (disabled button / static badge when already submitted).
- After submission, refetch relevant queries so the Estimate Register reflects status immediately without manual reload; JWT auth via bearer token is the established API pattern.
- Estimate/invoice/payment/WCC logic and DB schema are frozen without explicit instruction; changes must stay minimal, no unrelated refactors.

## Open questions & assumptions

- Assumed the estimate register refetch is covered by invalidating/refetching the invoice/estimate queries; verify cache keys cover all views.
- Verified against invoice `26-27/SM/173`; behavior for invoices with no linked estimate beyond the disabled/tooltip path hasn't been broadly tested.
- Whether other pages (e.g. invoice lists) should also expose submission actions is undecided.