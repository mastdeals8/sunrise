import type { TransportComplianceSummary } from "./transportCompliance";

export interface CombinedReadinessDisplay {
  label: "Inv Ready · TP Pending" | "Inv Ready";
  tone: "amber" | "green";
  pendingCount: number;
  totalRequired: number;
}

/**
 * Pure display combiner for the derived "Inv Ready · TP" status.
 *
 * Returns null whenever the persisted workflow status should be shown as-is:
 * - invoice requirements are incomplete, or
 * - no transport receipt is required (non-ABLBL project, or no outstation
 *   transport lines).
 *
 * Transport completion comes from evaluateTransportCompliance, which matches
 * per-store receipt requirements against actual uploaded documents — not raw
 * file counts. Entirely derived: no database state is read or written.
 */
export function getCombinedReadinessDisplay(
  isInvoiceReady: boolean,
  transport: TransportComplianceSummary | null | undefined
): CombinedReadinessDisplay | null {
  if (!isInvoiceReady) return null;
  if (!transport || !transport.hasOutstation) return null;
  const totalRequired = transport.pendingCount + transport.uploadedCount;
  if (transport.pendingCount > 0) {
    return {
      label: "Inv Ready · TP Pending",
      tone: "amber",
      pendingCount: transport.pendingCount,
      totalRequired,
    };
  }
  return { label: "Inv Ready", tone: "green", pendingCount: 0, totalRequired };
}
