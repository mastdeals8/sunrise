import React from "react";
import { isBoltMode, supabase } from "../../../lib/supabase";
import { fetchEstimateItems, fetchDeliveryChallansForEstimate, fetchExecutionStores, fetchExecutionDocuments, fetchInvoiceForEstimate, uploadToStorage, registerExecutionDocument, deleteExecutionDocument, updateExecutionDocumentMetadata, openExecutionDocument, isActiveDeliveryChallan, isWccDeliveryChallan, getActiveCompanyId, updateEstimate, fetchInvoicePacketRequirements } from "../../../lib/api";
import { ArrowLeft, Camera, CircleCheck as CheckCircle, CircleCheck as CheckCircle2, ChevronRight, Clock, Download, ExternalLink, Eye, File, FileCheck2, FilePlus, FileText, FileUp, Image as ImageIcon, IndianRupee, MapPin, Package, Paperclip, Printer, RefreshCw, Trash2, TrendingUp, Truck, Upload, X, CircleAlert as AlertCircle, Activity as ActivityIcon, Zap } from "lucide-react";
import { StatusBadge } from "@/components/ui-kit";
import type { Client, Brand, Store, Estimate, DeliveryChallan, Product } from "../types";
import ProjectUploadModal, { type UploadMode } from "./ProjectUploadModal";
import { isAblblFormat } from "../../../../../shared/textFormat";
import { getEstimateScopedStores } from "@shared/storeScoping";
import { evaluateTransportCompliance, isVerifiedTransportInvoice, type StoreTransportRequirement } from "../../../../../shared/transportCompliance";
import { getCombinedReadinessDisplay } from "../../../../../shared/combinedReadiness";
import { orderedStoreKeysFromGrouping } from "../utils/estimateOrdering";
import { evaluateInvoiceReadinessFromStoreRows, type InvoiceReadinessResult, type InvoicePacketRequirements, DEFAULT_INVOICE_PACKET_REQUIREMENTS, resolveInvoicePacketRequirements } from "@shared/invoiceReadiness";

// ── Types ────────────────────────────────────────────────────────────────────

type ProjectTab = "overview" | "photos" | "wcc" | "execution" | "documents" | "invoice" | "activity";

interface ExecDoc {
  id: number;
  estimateId: number;
  deliveryChallanId: number | null;
  storeCode: string | null;
  documentType: string;
  filePath: string;
  originalFileName: string | null;
  mimeType: string | null;
  fileSize: number | null;
  status: string;
  version: number;
  uploadedVia: string | null;
  uploadedAt: string | null;
  createdAt: string;
  metadata: any;
}

interface ExecStoreRow {
  id: number;
  estimateId: number;
  storeId: number | null;
  storeCode: string;
  sapCode?: string | null;
  storeName: string | null;
  storeCity: string | null;
  storeState: string | null;
  status: string;
  billingReady: boolean;
  notes: string | null;
  stats: {
    wccCount: number;
    dcCount: number;
    photoCount: number;
    signedWccCount: number;
    signedDcCount: number;
  };
  wccRecords: DeliveryChallan[];
  dcRecords: DeliveryChallan[];
  signedWccDocuments: ExecDoc[];
  photoDocuments: ExecDoc[];
  documents: ExecDoc[];
}

interface ProjectInvoice {
  id: number;
  invoiceNumber: string;
  date: string;
  dueDate: string;
  totalAmount: number;
  paidAmount: number;
  balanceAmount: number;
  status: string;
  remarks: string | null;
  transportCost: number | null;
  followUpStatus: string | null;
}

interface ProjectData {
  estimate: Estimate;
  items: any[];
  challans: DeliveryChallan[];
  stores: ExecStoreRow[];
  projectDocuments: ExecDoc[];
  invoices: ProjectInvoice[];
  // Bolt-only source rows retained so a canonical delivery_challans update can
  // rebuild the view without another project-wide fetch.
  allExecutionDocuments?: any[];
  executionOverlays?: any[];
}

interface AuditEntry {
  id: number;
  action: string;
  entityType: string;
  entityLabel: string | null;
  userName: string | null;
  estimateId: number | null;
  createdAt: string;
}

interface ProjectWorkspaceProps {
  estimate: Estimate;
  clients: Client[];
  brands: Brand[];
  stores: Store[];
  products: Product[];
  canonicalChallans?: DeliveryChallan[];
  token: string | null;
  onBack: () => void;
  onOpenWcc: (dc: DeliveryChallan, msg?: string) => void;
  onPreviewWcc: (dc: DeliveryChallan) => void;
  onGenerateWcc: (storeCode: string, storeId?: number | null) => void;
  onPrintWcc?: (dc: DeliveryChallan) => void;
  onOpenInvoice: (args: { estimateId?: number | null; invoiceId?: number | null }) => void;
  onPoUpload: (est: Estimate) => void;
  onRefresh: () => void;
  initialTab?: ProjectTab;
  externalRefreshKey?: number;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const fmt = (n: number | null | undefined) =>
  (Number.isFinite(Number(n)) ? Number(n) : 0).toLocaleString("en-IN", { minimumFractionDigits: 0, maximumFractionDigits: 0 });

const fmtCur = (n: number | null | undefined) =>
  `₹ ${fmt(n)}`;

const fmtBytes = (b: number | null) => {
  if (!b) return "";
  if (b < 1024) return `${b}B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)}KB`;
  return `${(b / 1024 / 1024).toFixed(1)}MB`;
};

const validDate = (s: string | null | undefined) => {
  if (!s) return null;
  const d = new Date(s);
  return Number.isFinite(d.getTime()) ? d : null;
};

const fmtDate = (s: string | null | undefined) => {
  const d = validDate(s);
  return d ? d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "—";
};

const fmtDateTime = (s: string | null | undefined) => {
  const d = validDate(s);
  if (!d) return "—";
  return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short" }) +
    " " + d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true });
};

const safeDocumentUrl = (value: string | null | undefined) => {
  const raw = String(value || "").trim();
  if (!raw || /[\x00-\x1f\x7f]/.test(raw)) return null;
  if (/^(javascript|data):/i.test(raw)) return null;
  if (/^(https?:|blob:)/i.test(raw)) {
    try {
      new URL(raw);
      return raw;
    } catch {
      return null;
    }
  }
  return raw.startsWith("/") ? raw : `/${raw.replace(/^\/+/, "")}`;
};

const fetchJson = async (url: string, init?: RequestInit) => {
  const res = await fetch(url, init);
  const contentType = res.headers.get("content-type") || "";
  const text = await res.text();
  if (!res.ok) {
    let message = `Failed to load project (${res.status})`;
    try {
      const body = text ? JSON.parse(text) : null;
      if (body?.message) message = body.message;
    } catch { /* keep status message */ }
    throw new Error(message);
  }
  if (!contentType.includes("application/json")) {
    throw new Error(`Project API returned ${contentType || "non-JSON"} instead of JSON`);
  }
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    throw new Error("Project API returned invalid JSON");
  }
};

const normalizeExecDoc = (doc: Partial<ExecDoc> | null | undefined): ExecDoc => ({
  id: Number(doc?.id || 0),
  estimateId: Number(doc?.estimateId || 0),
  deliveryChallanId: doc?.deliveryChallanId == null ? null : Number(doc.deliveryChallanId),
  storeCode: doc?.storeCode ?? null,
  documentType: String(doc?.documentType || "extra"),
  filePath: String(doc?.filePath || ""),
  originalFileName: doc?.originalFileName ?? null,
  mimeType: doc?.mimeType ?? null,
  fileSize: doc?.fileSize == null ? null : Number(doc.fileSize),
  status: String(doc?.status || "active"),
  version: Number(doc?.version || 1),
  uploadedVia: doc?.uploadedVia ?? null,
  uploadedAt: doc?.uploadedAt ?? null,
  createdAt: String(doc?.createdAt || ""),
  metadata: doc?.metadata || {},
});

const normalizeStoreRow = (row: Partial<ExecStoreRow> | null | undefined): ExecStoreRow => {
  const stats = (row?.stats || {}) as Partial<ExecStoreRow["stats"]>;
  return {
    id: Number(row?.id || 0),
    estimateId: Number(row?.estimateId || 0),
    storeId: row?.storeId == null ? null : Number(row.storeId),
    storeCode: String(row?.storeCode || ""),
    storeName: row?.storeName ?? null,
    storeCity: row?.storeCity ?? null,
    storeState: row?.storeState ?? null,
    status: String(row?.status || "pending_execution"),
    billingReady: Boolean(row?.billingReady),
    notes: row?.notes ?? null,
    stats: {
      wccCount: Number(stats.wccCount || 0),
      dcCount: Number(stats.dcCount || 0),
      photoCount: Number(stats.photoCount || 0),
      signedWccCount: Number(stats.signedWccCount || 0),
      signedDcCount: Number(stats.signedDcCount || 0),
    },
    wccRecords: Array.isArray(row?.wccRecords) ? row.wccRecords : [],
    dcRecords: Array.isArray(row?.dcRecords) ? row.dcRecords : [],
    signedWccDocuments: Array.isArray(row?.signedWccDocuments) ? row.signedWccDocuments.map(normalizeExecDoc) : [],
    photoDocuments: Array.isArray(row?.photoDocuments) ? row.photoDocuments.map(normalizeExecDoc) : [],
    documents: Array.isArray(row?.documents) ? row.documents.map(normalizeExecDoc) : [],
  };
};

const normalizeProjectData = (payload: any): ProjectData => ({
  estimate: payload?.estimate,
  items: Array.isArray(payload?.items) ? payload.items : [],
  challans: Array.isArray(payload?.challans) ? payload.challans : [],
  stores: Array.isArray(payload?.stores) ? payload.stores.map(normalizeStoreRow) : [],
  projectDocuments: Array.isArray(payload?.projectDocuments) ? payload.projectDocuments.map(normalizeExecDoc) : [],
  allExecutionDocuments: Array.isArray(payload?.allExecutionDocuments) ? payload.allExecutionDocuments : [],
  executionOverlays: Array.isArray(payload?.executionOverlays) ? payload.executionOverlays : [],
  invoices: Array.isArray(payload?.invoices) ? payload.invoices.map((inv: any) => ({
    ...inv,
    id: Number(inv?.id || 0),
    invoiceNumber: String(inv?.invoiceNumber || ""),
    totalAmount: Number(inv?.totalAmount || 0),
    paidAmount: Number(inv?.paidAmount || 0),
    balanceAmount: Number(inv?.balanceAmount ?? (Number(inv?.totalAmount || 0) - Number(inv?.paidAmount || 0))),
    transportCost: inv?.transportCost == null ? null : Number(inv.transportCost),
  })) : [],
});

const isActiveChallan = isActiveDeliveryChallan;
const challanStoreCode = (challan: any) => String(challan?.metadata?.storeCode ?? challan?.storeCode ?? "").trim();
const isWccChallan = isWccDeliveryChallan;

// Installation photos are exclusively files uploaded through Upload Photos.
// `wcc_photo` is an internal WCC-builder artifact and must never
// leak into project photos, execution counts, or general documents.
const isInstallationPhoto = (doc: any) =>
  doc?.documentType === "photo" &&
  doc?.documentType !== "wcc_photo" &&
  doc?.metadata?.source !== "delivery_challans.metadata.photos" &&
  doc?.metadata?.source !== "delivery_challans.photoPath";

const estimateStoreScope = (estimate: Estimate, items: any[], masterStores: Store[], challans: DeliveryChallan[]) => {
  const grouping = (estimate.storeGrouping || {}) as Record<string, any>;
  const scope = new Map<string, { storeId: number | null; storeCode: string; sapCode?: string | null; storeName: string | null; storeCity: string | null; storeState: string | null }>();
  const add = (storeId: number | null, fallback: any = {}) => {
    const master = storeId ? masterStores.find(store => store.id === storeId) : undefined;
    const storeCode = String(master?.storeCode || fallback.storeCode || fallback.store_code || "").trim();
    const key = String(storeId || storeCode || "").toLowerCase();
    if (!key || scope.has(key)) return;
    scope.set(key, {
      storeId: master?.id ?? storeId,
      storeCode,
      sapCode: master?.sapCode || fallback.sapCode || fallback.sap_code || null,
      storeName: master?.name || fallback.storeName || fallback.store_name || null,
      storeCity: master?.city || fallback.storeCity || fallback.store_city || null,
      storeState: master?.state || fallback.storeState || fallback.store_state || null,
    });
  };

  // Preserve the exact sequence in which stores appear in the Estimate.
  orderedStoreKeysFromGrouping(grouping).forEach(sid => {
    const group = grouping[sid];
    add(Number(sid) || null, group);
  });
  if (scope.size === 0 && estimate.storeId) add(estimate.storeId);
  if (scope.size === 0) {
    items.forEach(item => {
      const code = String(item?.storeCode || "").trim();
      const master = masterStores.find(store => store.storeCode === code);
      add(master?.id ?? null, { storeCode: code });
    });
  }
  // Legacy estimates without grouping still remain visible when their saved
  // WCC supplies the only historical store reference.
  if (scope.size === 0) {
    challans.filter(isActiveChallan).forEach(challan => add(Number(challan?.metadata?.storeId || 0) || null, {
      storeCode: challanStoreCode(challan),
      storeName: challan?.metadata?.storeName,
      storeCity: challan?.metadata?.city,
      storeState: challan?.metadata?.state,
    }));
  }
  return Array.from(scope.values());
};

export const projectStoresFromCanonicalRecords = (
  estimate: Estimate,
  items: any[],
  masterStores: Store[],
  challans: DeliveryChallan[],
  documents: any[],
  executionOverlays: any[] = [],
): ExecStoreRow[] => {
  const activeChallans = challans.filter(isActiveChallan);
  return estimateStoreScope(estimate, items, masterStores, activeChallans).map((scope, index) => {
    const overlay = executionOverlays.find(row =>
      (scope.storeId != null && Number(row.storeId) === scope.storeId) ||
      (scope.storeCode && String(row.storeCode || "").trim().toLowerCase() === scope.storeCode.toLowerCase()),
    );
    const storeChallans = activeChallans.filter(challan => {
      const challanStoreId = Number(challan?.metadata?.storeId || 0) || null;
      if (scope.storeId != null && challanStoreId != null) {
        return scope.storeId === challanStoreId;
      }
      const code = challanStoreCode(challan);
      if (code && scope.storeCode) {
        return code.toLowerCase() === scope.storeCode.toLowerCase();
      }
      return false;
    });
    const storeDcIds = new Set(storeChallans.map(c => c.id));
    const storeDocs = documents.filter(doc => {
      if (doc?.deliveryChallanId && storeDcIds.has(Number(doc.deliveryChallanId))) {
        return true;
      }
      const docStoreId = Number(doc?.metadata?.storeId || 0) || null;
      if (scope.storeId != null && docStoreId != null) {
        return scope.storeId === docStoreId;
      }
      const docCode = String(doc?.storeCode || "").trim().toLowerCase();
      if (docCode && scope.storeCode) {
        return docCode === scope.storeCode.toLowerCase();
      }
      return false;
    });
    const wccRecords = storeChallans.filter(isWccChallan);
    const dcRecords = storeChallans.filter(challan => !isWccChallan(challan));
    const photoDocuments = storeDocs.filter(isInstallationPhoto);
    const signedWccDocuments = storeDocs.filter(doc => doc.documentType === "signed_wcc" || doc.documentType === "signed_dc");
    return normalizeStoreRow({
      id: Number(overlay?.id || 0) || -(index + 1),
      estimateId: estimate.id,
      storeId: scope.storeId,
      storeCode: scope.storeCode,
      sapCode: scope.sapCode || null,
      storeName: scope.storeName,
      storeCity: scope.storeCity,
      storeState: scope.storeState,
      status: overlay?.status || "pending_execution",
      billingReady: Boolean(overlay?.billingReady),
      notes: overlay?.notes || null,
      wccRecords,
      dcRecords,
      photoDocuments,
      signedWccDocuments,
      documents: storeDocs.filter(doc => !["photo", "wcc_photo", "signed_wcc", "signed_dc"].includes(doc.documentType)),
      stats: {
        photoCount: photoDocuments.length,
        wccCount: wccRecords.length,
        dcCount: dcRecords.length,
        signedWccCount: signedWccDocuments.filter(doc => doc.documentType === "signed_wcc").length,
        signedDcCount: signedWccDocuments.filter(doc => doc.documentType === "signed_dc").length,
      },
    });
  });
};

const loadProjectDataFallback = async (estimate: Estimate, masterStores: Store[], authHeader: Record<string, string>, token?: string | null) => {
  const [items, challans, execStores, docs, invoice] = isBoltMode
    ? await Promise.all([
        fetchEstimateItems(token ?? null, estimate.id).catch(() => []),
        fetchDeliveryChallansForEstimate(token ?? null, estimate.id).catch(() => []),
        fetchExecutionStores(token ?? null, estimate.id).catch(() => []),
        fetchExecutionDocuments(token ?? null, estimate.id).catch(() => []),
        fetchInvoiceForEstimate(token ?? null, estimate.id).catch(() => null),
      ])
    : await Promise.all([
        fetchJson(`/api/operations/estimates/${estimate.id}/items`, { headers: authHeader }).catch(() => []),
        fetchJson(`/api/operations/delivery-challans/estimate/${estimate.id}`, { headers: authHeader }).catch(() => []),
        fetchJson(`/api/operations/execution-stores?estimateId=${estimate.id}`, { headers: authHeader }).catch(() => []),
        fetchJson(`/api/operations/execution-documents?estimateId=${estimate.id}`, { headers: authHeader }).catch(() => []),
        fetchJson(`/api/finance/invoices/estimate/${estimate.id}`, { headers: authHeader }).catch(() => null),
      ]);

  const stores = isBoltMode
    ? projectStoresFromCanonicalRecords(estimate, items, masterStores, challans, docs, execStores)
    : execStores;

  const projectDocuments = Array.isArray(docs)
    ? docs.filter((doc: any) => !doc?.storeCode || ["po", "transport_receipt", "transport_invoice", "extra"].includes(doc?.documentType))
    : [];
  return normalizeProjectData({
    estimate,
    items,
    challans,
    stores,
    projectDocuments,
    invoices: invoice ? [invoice] : [],
    allExecutionDocuments: docs,
    executionOverlays: execStores,
  });
};

const isImg = (doc: ExecDoc) =>
  Boolean((doc.mimeType && doc.mimeType.startsWith("image/")) ||
    /\.(png|jpe?g|gif|webp)$/i.test(doc.originalFileName || doc.filePath));

const isStoreBillingReady = (row: ExecStoreRow, reqs?: InvoicePacketRequirements) => {
  const r = reqs || DEFAULT_INVOICE_PACKET_REQUIREMENTS;
  const photoRequired = r.installationPhotos !== false;
  const requireGenWcc = Boolean(r.generatedWcc);
  const requireSignedWcc = Boolean(r.signedWcc);

  const hasPhotos = row.stats.photoCount > 0;
  const hasGenWcc = (row.stats.wccCount + (row.stats.dcCount || 0)) > 0;
  const hasSignedWcc = (row.stats.signedWccCount + (row.stats.signedDcCount || 0)) > 0;

  const photoSatisfied = !photoRequired || hasPhotos;

  let genWccSatisfied = true;
  let signedWccSatisfied = true;

  if (requireGenWcc && !requireSignedWcc) {
    genWccSatisfied = hasGenWcc || hasSignedWcc;
    signedWccSatisfied = true;
  } else if (requireSignedWcc && !requireGenWcc) {
    genWccSatisfied = true;
    signedWccSatisfied = hasSignedWcc;
  } else if (requireGenWcc && requireSignedWcc) {
    genWccSatisfied = hasGenWcc || hasSignedWcc;
    signedWccSatisfied = hasSignedWcc;
  }

  return (photoSatisfied && genWccSatisfied && signedWccSatisfied) || row.billingReady;
};

const statusBillingLabel = (row: ExecStoreRow, reqs?: InvoicePacketRequirements) => {
  const r = reqs || DEFAULT_INVOICE_PACKET_REQUIREMENTS;
  const photoRequired = r.installationPhotos !== false;
  const requireGenWcc = Boolean(r.generatedWcc);
  const requireSignedWcc = Boolean(r.signedWcc);

  const hasPhotos = row.stats.photoCount > 0;
  const hasGenWcc = (row.stats.wccCount + (row.stats.dcCount || 0)) > 0;
  const hasSignedWcc = (row.stats.signedWccCount + (row.stats.signedDcCount || 0)) > 0;

  const photoSatisfied = !photoRequired || hasPhotos;

  let genWccSatisfied = true;
  let signedWccSatisfied = true;

  if (requireGenWcc && !requireSignedWcc) {
    genWccSatisfied = hasGenWcc || hasSignedWcc;
    signedWccSatisfied = true;
  } else if (requireSignedWcc && !requireGenWcc) {
    genWccSatisfied = true;
    signedWccSatisfied = hasSignedWcc;
  } else if (requireGenWcc && requireSignedWcc) {
    genWccSatisfied = hasGenWcc || hasSignedWcc;
    signedWccSatisfied = hasSignedWcc;
  }

  const isStoreReady = photoSatisfied && genWccSatisfied && signedWccSatisfied;

  if (row.status === "completed") return { label: "Completed", cls: "bg-slate-100 text-slate-700 border-slate-200" };
  if (isStoreReady || row.billingReady) return { label: "Store Ready ✓", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" };
  if (requireSignedWcc && !hasSignedWcc && hasGenWcc && (!photoRequired || hasPhotos)) {
    return { label: "WCC Generated (Missing Signed Copy)", cls: "bg-amber-50 text-amber-700 border-amber-200" };
  }
  if (hasSignedWcc && photoRequired && !hasPhotos) return { label: "Signed WCC Uploaded (Missing Photo)", cls: "bg-blue-50 text-blue-700 border-blue-200" };
  if (hasGenWcc && photoRequired && !hasPhotos) return { label: "WCC Generated (Missing Photo)", cls: "bg-amber-50 text-amber-700 border-amber-200" };
  if (hasPhotos && (requireGenWcc || requireSignedWcc) && (!genWccSatisfied || !signedWccSatisfied)) {
    return { label: `Photos Uploaded (Missing ${requireSignedWcc && !signedWccSatisfied ? "Signed WCC" : "WCC"})`, cls: "bg-amber-50 text-amber-700 border-amber-200" };
  }
  return { label: "Pending (Missing Documents)", cls: "bg-slate-50 text-slate-500 border-slate-200" };
};

const actionLabel = (entry: AuditEntry) => {
  const base = entry.entityLabel || `${entry.entityType} #${entry.estimateId}`;
  const verbs: Record<string, string> = {
    create: "Created",
    update: "Updated",
    delete: "Deleted",
    status_change: "Status changed",
    approve: "Approved",
    reject: "Rejected",
  };
  return `${verbs[entry.action] || entry.action}: ${base}`;
};

// ── Small reusable pieces ─────────────────────────────────────────────────────

const Chip: React.FC<{ label: string; cls?: string }> = ({ label, cls = "bg-slate-100 text-slate-600 border-slate-200" }) => (
  <span className={`inline-block px-2 py-0.5 rounded border text-[10px] font-black uppercase tracking-wide ${cls}`}>{label}</span>
);

const SectionTitle: React.FC<{ children: React.ReactNode; action?: React.ReactNode }> = ({ children, action }) => (
  <div className="flex items-center justify-between mb-2">
    <h3 className="text-[11px] font-black uppercase tracking-wider text-slate-500">{children}</h3>
    {action}
  </div>
);

const IconBtn: React.FC<{ icon: React.ReactNode; title: string; onClick: () => void; danger?: boolean }> = ({ icon, title, onClick, danger }) => (
  <button
    type="button"
    title={title}
    onClick={onClick}
    className={`p-1.5 rounded border transition ${danger
      ? "text-red-500 border-red-100 hover:bg-red-50"
      : "text-slate-500 border-slate-100 hover:bg-slate-100 hover:text-slate-800"}`}
  >
    {icon}
  </button>
);

const DocRow: React.FC<{
  doc: ExecDoc;
  token: string | null;
  onDelete?: (doc: ExecDoc) => void;
  classificationBadge?: React.ReactNode;
  classificationAction?: React.ReactNode;
}> = ({ doc, token, onDelete, classificationBadge, classificationAction }) => {
  const Icon = isImg(doc) ? ImageIcon : doc.mimeType === "application/pdf" ? FileText : File;
  const fileUrl = safeDocumentUrl(doc.filePath);
  const name = doc.originalFileName || String(doc.filePath || "").split("/").pop() || "file";
  return (
    <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 px-3 py-2 border border-slate-100 rounded-lg hover:bg-slate-50 group">
      <Icon className="w-4 h-4 text-slate-400 shrink-0" />
      <span className="text-xs text-slate-700 flex-1 truncate font-medium min-w-[140px]" title={name}>{name}</span>
      {classificationBadge}
      {classificationAction}
      {doc.fileSize ? <span className="text-[10px] text-slate-400 shrink-0">{fmtBytes(doc.fileSize)}</span> : null}
      <div className="flex items-center gap-1 opacity-80 sm:opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
        {doc.filePath && (
          <>
            <button
              type="button"
              onClick={() => openExecutionDocument(doc.filePath, false, doc.estimateId, doc.documentType === "po" || doc.documentType === "client_po", doc.id ? Number(doc.id) : undefined).catch(err => alert(err?.message || "Could not open document"))}
              className="p-1 text-slate-500 hover:text-slate-800"
              title="View"
            >
              <Eye className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => openExecutionDocument(doc.filePath, true, doc.estimateId, doc.documentType === "po" || doc.documentType === "client_po", doc.id ? Number(doc.id) : undefined).catch(err => alert(err?.message || "Could not download document"))}
              className="p-1 text-slate-500 hover:text-slate-800"
              title="Download"
            >
              <Download className="w-3.5 h-3.5" />
            </button>
          </>
        )}
        {onDelete && (
          <button type="button" onClick={() => onDelete(doc)} className="p-1 text-red-400 hover:text-red-600" title="Delete">
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    </div>
  );
};

// ── Store Detail Drawer ───────────────────────────────────────────────────────

const StoreDrawer: React.FC<{
  row: ExecStoreRow;
  estimate: Estimate;
  token: string | null;
  onClose: () => void;
  onOpenWcc: (dc: DeliveryChallan, msg?: string) => void;
  onPreviewWcc: (dc: DeliveryChallan) => void;
  onGenerateWcc: (storeCode: string, storeId?: number | null) => void;
  onPrintWcc?: (dc: DeliveryChallan) => void;
  onRefresh: () => void;
}> = ({ row, estimate, token, onClose, onOpenWcc, onPreviewWcc, onGenerateWcc, onPrintWcc, onRefresh }) => {
  const [notes, setNotes] = React.useState(row.notes || "");
  const [savingNotes, setSavingNotes] = React.useState(false);
  const [togglingBilling, setTogglingBilling] = React.useState(false);
  const [uploading, setUploading] = React.useState(false);
  const photoInputRef = React.useRef<HTMLInputElement>(null);
  const signedInputRef = React.useRef<HTMLInputElement>(null);

  const authHeader = { Authorization: `Bearer ${token}` };

  const saveNotes = async () => {
    setSavingNotes(true);
    try {
      if (isBoltMode) {
        const { error } = await supabase
          .from("execution_stores")
          .update({ notes })
          .eq("id", row.id);
        if (error) throw new Error(error.message);
      } else {
        await fetch(`/api/operations/execution-stores/${row.id}`, {
          method: "PATCH",
          headers: { ...authHeader, "Content-Type": "application/json" },
          body: JSON.stringify({ notes }),
        });
      }
      onRefresh();
    } catch (e: any) {
      alert(e?.message || "Failed to save notes.");
    } finally {
      setSavingNotes(false);
    }
  };

  const toggleBilling = async () => {
    setTogglingBilling(true);
    try {
      if (isBoltMode) {
        const { error } = await supabase
          .from("execution_stores")
          .update({ billing_ready: !row.billingReady })
          .eq("id", row.id);
        if (error) throw new Error(error.message);
      } else {
        await fetch(`/api/operations/execution-stores/${row.id}`, {
          method: "PATCH",
          headers: { ...authHeader, "Content-Type": "application/json" },
          body: JSON.stringify({ billingReady: !row.billingReady }),
        });
      }
      onRefresh();
    } catch (e: any) {
      alert(e?.message || "Failed to update billing status.");
    } finally {
      setTogglingBilling(false);
    }
  };

  const uploadDoc = async (file: File, docType: "photo" | "signed_wcc") => {
    setUploading(true);
    try {
      let filePath: string;
      let fileName = file.name;

      if (isBoltMode) {
        const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
        const storagePath = `estimate-${estimate.id}/${row.storeCode}/${Date.now()}-${safeName}`;
        const { storagePath: saved } = await uploadToStorage("execution-documents", storagePath, file);
        filePath = saved;
      } else {
        const fd = new FormData();
        fd.append("file", file);
        const upRes = await fetch("/api/operations/upload", { method: "POST", headers: authHeader, body: fd });
        if (!upRes.ok) throw new Error("Upload failed");
        const data = await upRes.json();
        filePath = data.filePath;
        fileName = data.fileName || file.name;
      }

      await registerExecutionDocument(token, {
        estimateId: estimate.id,
        storeCode: row.storeCode,
        documentType: docType,
        filePath,
        originalFileName: fileName,
        mimeType: file.type || null,
        fileSize: file.size || null,
        uploadedVia: "project_workspace",
        companyId: estimate.companyId || (estimate as any).company_id || getActiveCompanyId(),
      });
      onRefresh();
    } catch (e: any) {
      alert(e?.message || "Upload failed. Please try again.");
    } finally {
      setUploading(false);
    }
  };

  const deleteDoc = async (doc: ExecDoc) => {
    if (!confirm(`Delete ${doc.originalFileName || "this file"}?`)) return;
    try {
      await deleteExecutionDocument(token, doc.id);
      onRefresh();
    } catch (e: any) {
      alert(e?.message || "Delete failed.");
    }
  };

  const billingStatus = statusBillingLabel(row);
  const primaryWcc = row.wccRecords[0] || null;
  const hasWcc = row.wccRecords.length > 0 || row.dcRecords.length > 0;

  return (
    <div className="fixed inset-0 z-[200] flex items-stretch justify-end" onClick={onClose}>
      <div
        className="w-full max-w-[520px] bg-white border-l border-slate-200 shadow-2xl flex flex-col overflow-y-auto"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 flex items-start justify-between gap-3 sticky top-0 bg-white z-10">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <MapPin className="w-4 h-4 text-orange-500 shrink-0" />
              <span className="font-black text-slate-900">{row.storeName || row.storeCode}</span>
              <Chip label={row.storeCode} cls="bg-slate-100 text-slate-600 border-slate-200" />
              {row.sapCode && <Chip label={`SAP: ${row.sapCode}`} cls="bg-amber-50 text-amber-800 border-amber-200" />}
              <Chip label={billingStatus.label} cls={billingStatus.cls} />
            </div>
            {(row.storeCity || row.storeState) && (
              <p className="text-xs text-slate-500 mt-0.5 ml-6">{[row.storeCity, row.storeState].filter(Boolean).join(", ")}</p>
            )}
          </div>
          <button type="button" onClick={onClose} className="p-1.5 text-slate-400 hover:text-slate-700 rounded">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 p-5 space-y-6">
          {/* Photos */}
          <div>
            <SectionTitle action={
              <label className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded border text-xs font-bold cursor-pointer transition ${uploading ? "opacity-60 pointer-events-none" : "bg-orange-50 border-orange-200 text-orange-700 hover:bg-orange-100"}`}>
                <Camera className="w-3.5 h-3.5" />
                {uploading ? "Uploading…" : "Upload Photo"}
                <input
                  ref={photoInputRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  multiple
                  disabled={uploading}
                  onChange={async e => {
                    const files = Array.from(e.target.files || []);
                    e.target.value = "";
                    for (const f of files) await uploadDoc(f, "photo");
                  }}
                />
              </label>
            }>
              Photos ({row.stats.photoCount})
            </SectionTitle>
            {row.photoDocuments.length > 0 ? (
              <div className="grid grid-cols-3 gap-2">
                {row.photoDocuments.map(doc => {
                  const fileUrl = safeDocumentUrl(doc.filePath);
                  return (
                    <div key={doc.id} className="relative group aspect-square rounded-lg overflow-hidden border border-slate-200 bg-slate-50">
                      {isImg(doc) && fileUrl ? (
                        <img src={fileUrl} alt="" className="w-full h-full object-cover" />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center"><File className="w-8 h-8 text-slate-300" /></div>
                      )}
                      <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-1">
                        {doc.filePath && (
                          <button
                            type="button"
                            onClick={() => openExecutionDocument(doc.filePath, false, estimate?.id, false, doc.id ? Number(doc.id) : undefined).catch(err => alert(err?.message || "Could not open photo"))}
                            className="p-1 bg-white/90 rounded text-slate-700 hover:bg-white"
                            title="View"
                          >
                            <Eye className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <button type="button" onClick={() => deleteDoc(doc)} className="p-1 bg-white/90 rounded text-red-500 hover:bg-white" title="Delete">
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-slate-400 py-2">No photos yet.</p>
            )}
          </div>

          {/* WCC */}
          <div>
            <SectionTitle action={
              <div className="flex items-center gap-1.5">
                {!hasWcc ? (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onGenerateWcc(row.storeCode, row.storeId ?? null);
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border text-xs font-bold bg-blue-50 border-blue-200 text-blue-700 hover:bg-blue-100"
                  >
                    <FilePlus className="w-3.5 h-3.5" /> Generate WCC
                  </button>
                ) : primaryWcc && (
                  <button
                    type="button"
                    onClick={() => onOpenWcc(primaryWcc)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border text-xs font-bold bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100"
                  >
                    <Eye className="w-3.5 h-3.5" /> Edit WCC
                  </button>
                )}
              </div>
            }>
              WCC ({row.stats.wccCount + row.stats.dcCount})
            </SectionTitle>
            {[...row.wccRecords, ...row.dcRecords].length > 0 ? (
              <div className="space-y-1.5">
                {[...row.wccRecords, ...row.dcRecords].map(dc => (
                  <div key={dc.id} className="flex items-center gap-2 px-3 py-2 border border-slate-100 rounded-lg hover:bg-slate-50">
                    <FileCheck2 className="w-4 h-4 text-blue-500 shrink-0" />
                    <span className="text-xs font-mono font-bold text-slate-700 flex-1">{dc.dcNumber}</span>
                    <button type="button" onClick={() => onPreviewWcc(dc)} className="p-1 text-slate-400 hover:text-slate-700" title="View">
                      <Eye className="w-3.5 h-3.5" />
                    </button>
                    <button type="button" onClick={() => onOpenWcc(dc)} className="p-1 text-slate-400 hover:text-slate-700" title="Edit">
                      <Upload className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => (onPrintWcc ? onPrintWcc(dc) : onPreviewWcc(dc))}
                      className="p-1 text-slate-400 hover:text-slate-700"
                      title="Print"
                    >
                      <Printer className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-slate-400 py-2">No WCC generated yet.</p>
            )}
          </div>

          {/* Signed WCC */}
          <div>
            <SectionTitle action={
              <label className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded border text-xs font-bold cursor-pointer transition ${uploading ? "opacity-60 pointer-events-none" : "bg-emerald-50 border-emerald-200 text-emerald-700 hover:bg-emerald-100"}`}>
                <FileCheck2 className="w-3.5 h-3.5" />
                Upload Signed WCC
                <input
                  ref={signedInputRef}
                  type="file"
                  accept=".pdf,image/*"
                  className="hidden"
                  disabled={uploading}
                  onChange={async e => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) await uploadDoc(file, "signed_wcc");
                  }}
                />
              </label>
            }>
              Signed WCC ({row.stats.signedWccCount + row.stats.signedDcCount})
            </SectionTitle>
            {row.signedWccDocuments.length > 0 ? (
              <div className="space-y-1.5">
                {row.signedWccDocuments.map(doc => (
                  <DocRow key={doc.id} doc={doc} token={token} onDelete={deleteDoc} />
                ))}
              </div>
            ) : (
              <p className="text-xs text-slate-400 py-2">No signed WCC uploaded yet.</p>
            )}
          </div>

          {/* Notes */}
          <div>
            <SectionTitle>Notes</SectionTitle>
            <textarea
              value={notes}
              onChange={e => setNotes(e.target.value)}
              rows={3}
              placeholder="Add store-level notes here…"
              className="w-full border border-slate-200 rounded-lg px-3 py-2 text-xs text-slate-700 resize-none focus:outline-none focus:border-orange-300"
            />
            {notes !== (row.notes || "") && (
              <button
                type="button"
                onClick={saveNotes}
                disabled={savingNotes}
                className="mt-1.5 px-3 py-1.5 rounded border text-xs font-bold bg-slate-800 text-white hover:bg-slate-700 disabled:opacity-50"
              >
                {savingNotes ? "Saving…" : "Save Notes"}
              </button>
            )}
          </div>

          {/* Billing toggle */}
          <div className="pt-2 border-t border-slate-100">
            <button
              type="button"
              onClick={toggleBilling}
              disabled={togglingBilling}
              className={`w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg border font-bold text-sm transition ${row.billingReady
                ? "bg-emerald-50 border-emerald-300 text-emerald-700 hover:bg-emerald-100"
                : "bg-white border-slate-200 text-slate-600 hover:bg-slate-50"
              }`}
            >
              <CheckCircle className={`w-4 h-4 ${row.billingReady ? "text-emerald-600" : "text-slate-300"}`} />
              {togglingBilling ? "Updating…" : row.billingReady ? "Billing Ready ✓ (Click to unmark)" : "Mark as Billing Ready"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

// ── Tab: Overview ─────────────────────────────────────────────────────────────

const OverviewTab: React.FC<{
  data: ProjectData;
  clients: Client[];
  brands: Brand[];
  invoiceReadiness?: InvoiceReadinessResult | null;
  packetRequirements?: InvoicePacketRequirements;
  onGoToTab: (t: ProjectTab) => void;
  onPoUpload: (est: Estimate) => void;
  onOpenInvoice: () => void;
}> = ({ data, clients, brands, invoiceReadiness, packetRequirements, onGoToTab, onPoUpload, onOpenInvoice }) => {
  const { estimate, stores, invoices } = data;
  const client = clients.find(c => c.id === estimate.clientId);
  const brand = brands.find(b => b.id === estimate.brandId);
  const inv = invoices[0] || null;

  const total = stores.length;
  const completed = stores.filter(s => (s.stats.signedWccCount + s.stats.signedDcCount) > 0).length;
  const billing = stores.filter(s => isStoreBillingReady(s, packetRequirements)).length;
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;

  return (
    <div className="space-y-5">
      {/* Project Info */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 grid grid-cols-2 md:grid-cols-3 gap-4">
        <div>
          <p className="text-[10px] uppercase tracking-wider font-black text-slate-400">Client</p>
          <p className="text-sm font-bold text-slate-800 mt-0.5">{client?.name || "—"}</p>
        </div>
        {brand && <div>
          <p className="text-[10px] uppercase tracking-wider font-black text-slate-400">Brand</p>
          <p className="text-sm font-bold text-slate-800 mt-0.5">{brand.name}</p>
        </div>}
        <div>
          <p className="text-[10px] uppercase tracking-wider font-black text-slate-400">Estimate</p>
          <p className="text-sm font-mono font-bold text-orange-700 mt-0.5">{estimate.estimateNumber}</p>
        </div>
        <div>
          <p className="text-[10px] uppercase tracking-wider font-black text-slate-400">PO Number</p>
          <p className="text-sm font-mono font-bold text-slate-800 mt-0.5">{estimate.poNumber || <span className="text-slate-400 font-normal">Not received</span>}</p>
        </div>
        <div>
          <p className="text-[10px] uppercase tracking-wider font-black text-slate-400">Total Value</p>
          <p className="text-sm font-mono font-bold text-slate-800 mt-0.5">{fmtCur(estimate.totalAmount)}</p>
        </div>
        <div>
          <p className="text-[10px] uppercase tracking-wider font-black text-slate-400">Invoice Status</p>
          <p className="text-sm font-bold mt-0.5">
            {inv ? <StatusBadge status={inv.status} /> : <span className="text-slate-400 text-xs">Not raised</span>}
          </p>
        </div>
      </div>

      {/* Invoice Readiness Card */}
      {invoiceReadiness?.hasPo && (
        invoiceReadiness.isInvoiceReady ? (
          <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-full bg-emerald-100 border border-emerald-200 flex items-center justify-center shrink-0 mt-0.5">
                <CheckCircle className="w-5 h-5 text-emerald-600" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-mono font-black text-xs uppercase tracking-wider text-emerald-800 bg-emerald-100 px-2 py-0.5 rounded border border-emerald-200">
                    INVOICE READY
                  </span>
                  <span className="text-xs font-bold text-emerald-900">
                    All {invoiceReadiness.totalStores} store{invoiceReadiness.totalStores === 1 ? "" : "s"} complete & ready for billing
                  </span>
                </div>
                <p className="text-xs text-emerald-700 mt-1">
                  Every linked store has verified installation photos uploaded and a generated WCC. The project is cleared for invoicing.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onOpenInvoice}
              className="shrink-0 inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs shadow-sm transition"
            >
              <IndianRupee className="w-3.5 h-3.5" />
              {inv ? "View Invoice" : "Create Invoice"}
            </button>
          </div>
        ) : (
          <div className="bg-amber-50/70 border border-amber-200 rounded-xl p-5 space-y-3">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-full bg-amber-100 border border-amber-200 flex items-center justify-center shrink-0 mt-0.5">
                <Clock className="w-5 h-5 text-amber-600" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-mono font-black text-xs uppercase tracking-wider text-amber-800 bg-amber-100 px-2 py-0.5 rounded border border-amber-200">
                    PO RECEIVED · PENDING COMPLETION
                  </span>
                  <span className="text-xs font-bold text-amber-900">
                    {invoiceReadiness.completedStores} of {invoiceReadiness.totalStores} stores completed
                  </span>
                </div>
                <p className="text-xs text-amber-700 mt-1">
                  Every store requires at least one installation photo and a generated WCC before transitioning to Invoice Ready.
                </p>
              </div>
            </div>

            {/* Incomplete Stores Breakdown */}
            {invoiceReadiness.incompleteStores.length > 0 && (
              <div className="bg-white border border-amber-100 rounded-lg p-3 space-y-2">
                <p className="text-[10px] uppercase font-black tracking-wider text-slate-400">
                  Stores Requiring Completion ({invoiceReadiness.incompleteStores.length})
                </p>
                <div className="divide-y divide-slate-100">
                  {invoiceReadiness.incompleteStores.map((st) => (
                    <div key={st.storeCode || st.storeId || Math.random()} className="py-2 first:pt-0 last:pb-0 flex flex-col sm:flex-row sm:items-center justify-between gap-1 text-xs">
                      <div className="font-semibold text-slate-800 flex items-center gap-2">
                        <span className="font-mono text-orange-700">{st.storeCode || "Store"}</span>
                        <span>{st.storeName}</span>
                      </div>
                      <div className="flex items-center gap-2 flex-wrap">
                        {st.missing.map((req) => (
                          <span key={req} className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-200 flex items-center gap-1">
                            <AlertCircle className="w-3 h-3 text-amber-600" />
                            Missing {req}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )
      )}

      {/* Progress */}
      <div className="bg-white border border-slate-200 rounded-xl p-5">
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-[11px] font-black uppercase tracking-wider text-slate-500">Execution Progress</h3>
          <span className="text-xs font-bold text-slate-700">{pct}%</span>
        </div>
        <div className="h-2 rounded-full bg-slate-100 overflow-hidden mb-4">
          <div className="h-full rounded-full bg-orange-500 transition-all" style={{ width: `${pct}%` }} />
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          {[
            { label: "Total Stores", val: total, icon: <MapPin className="w-3.5 h-3.5" /> },
            { label: "Photos Done", val: stores.filter(s => s.stats.photoCount > 0).length, icon: <Camera className="w-3.5 h-3.5" /> },
            { label: "WCC Generated", val: stores.filter(s => (s.stats.wccCount + s.stats.dcCount) > 0).length, icon: <FileCheck2 className="w-3.5 h-3.5" /> },
            { label: "Billing Ready", val: billing, icon: <CheckCircle className="w-3.5 h-3.5 text-emerald-500" /> },
          ].map(k => (
            <div key={k.label} className="bg-slate-50 rounded-lg px-3 py-2.5 flex items-center gap-2">
              <span className="text-slate-400">{k.icon}</span>
              <div>
                <div className="text-lg font-black text-slate-900">{k.val}</div>
                <div className="text-[10px] text-slate-500 font-semibold">{k.label}</div>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Quick Actions */}
      <div className="bg-white border border-slate-200 rounded-xl p-5">
        <h3 className="text-[11px] font-black uppercase tracking-wider text-slate-500 mb-3">Quick Actions</h3>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => onGoToTab("execution")} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold bg-orange-50 border-orange-200 text-orange-700 hover:bg-orange-100">
            <TrendingUp className="w-3.5 h-3.5" /> View Execution
          </button>
          <button type="button" onClick={() => onPoUpload(estimate)} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold bg-white border-slate-200 text-slate-700 hover:bg-slate-50">
            <Package className="w-3.5 h-3.5" /> {estimate.poNumber ? "View PO" : "Upload PO"}
          </button>
          <button type="button" onClick={() => onGoToTab("documents")} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold bg-white border-slate-200 text-slate-700 hover:bg-slate-50">
            <Paperclip className="w-3.5 h-3.5" /> Documents
          </button>
          <button type="button" onClick={onOpenInvoice} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold bg-white border-slate-200 text-slate-700 hover:bg-slate-50">
            <IndianRupee className="w-3.5 h-3.5" /> {inv ? "View Invoice" : "Create Invoice"}
          </button>
          <button type="button" onClick={() => onGoToTab("activity")} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold bg-white border-slate-200 text-slate-700 hover:bg-slate-50">
            <Clock className="w-3.5 h-3.5" /> Activity
          </button>
        </div>
      </div>
    </div>
  );
};

// ── Tab: Installation Photos ──────────────────────────────────────────────────

const PHOTO_TYPE_LABELS: Record<string, string> = {
  Installation: "Installation",
  Front: "Front",
  Facade: "Facade",
  Window: "Window",
  "Full Store": "Full Store",
  "Before Work": "Before Work",
  "After Work": "After Work",
  Other: "Other",
};

const PhotoTypeChip: React.FC<{ type: string }> = ({ type }) => {
  const colors: Record<string, string> = {
    Installation: "bg-orange-50 text-orange-700 border-orange-200",
    Front: "bg-blue-50 text-blue-700 border-blue-200",
    Facade: "bg-violet-50 text-violet-700 border-violet-200",
    Window: "bg-cyan-50 text-cyan-700 border-cyan-200",
    "Full Store": "bg-teal-50 text-teal-700 border-teal-200",
    "Before Work": "bg-amber-50 text-amber-700 border-amber-200",
    "After Work": "bg-emerald-50 text-emerald-700 border-emerald-200",
    Other: "bg-slate-100 text-slate-600 border-slate-200",
  };
  return (
    <span className={`inline-block px-1.5 py-0.5 rounded border text-[10px] font-bold ${colors[type] || "bg-slate-100 text-slate-600 border-slate-200"}`}>
      {PHOTO_TYPE_LABELS[type] || type}
    </span>
  );
};

const PhotosTab: React.FC<{
  data: ProjectData;
  token: string | null;
  onOpenUpload: () => void;
  onRefresh: () => void;
}> = ({ data, token, onOpenUpload, onRefresh }) => {
  const { stores } = data;
  const totalPhotos = stores.reduce((s, r) => s + r.stats.photoCount, 0);
  const authHeader = { Authorization: `Bearer ${token}` };

  const deleteDoc = async (doc: ExecDoc) => {
    if (!confirm(`Delete ${doc.originalFileName || "this photo"}?`)) return;
    try {
      await deleteExecutionDocument(token, doc.id);
      onRefresh();
    } catch (e: any) {
      alert(e?.message || "Delete failed.");
    }
  };

  return (
    <div className="space-y-5">
      {/* Top bar */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Camera className="w-4 h-4 text-orange-500" />
          <span className="font-black text-slate-800">Installation Photos</span>
          <span className="px-2 py-0.5 rounded bg-orange-100 text-orange-700 text-[11px] font-black">{totalPhotos}</span>
        </div>
        <button
          type="button"
          onClick={onOpenUpload}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold bg-orange-600 border-orange-600 text-white hover:bg-orange-500"
        >
          <Camera className="w-3.5 h-3.5" /> Upload Photos
        </button>
      </div>

      {/* Per-store photo grid */}
      {stores.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-slate-400">
          <Camera className="w-8 h-8 mx-auto mb-2 opacity-30" />
          <p className="text-sm font-semibold">No stores found</p>
        </div>
      ) : (
        stores.map(store => {
          const photos = store.photoDocuments;
          // Group by photoType
          const grouped = photos.reduce<Record<string, ExecDoc[]>>((acc, doc) => {
            const t = doc.metadata?.photoType || "Other";
            if (!acc[t]) acc[t] = [];
            acc[t].push(doc);
            return acc;
          }, {});

          return (
            <div key={store.id} className="bg-white border border-slate-200 rounded-xl overflow-hidden">
              {/* Store header */}
              <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <MapPin className="w-3.5 h-3.5 text-orange-400 shrink-0" />
                  <span className="font-bold text-sm text-slate-800">{store.storeName || store.storeCode}</span>
                  <Chip label={store.storeCode} />
                  {store.sapCode && <Chip label={`SAP: ${store.sapCode}`} />}
                </div>
                <span className={`text-[11px] font-black px-2 py-0.5 rounded ${photos.length > 0 ? "bg-blue-100 text-blue-700" : "bg-slate-100 text-slate-500"}`}>
                  {photos.length} photo{photos.length !== 1 ? "s" : ""}
                </span>
              </div>

              <div className="p-4">
                {photos.length === 0 ? (
                  <div className="flex items-center gap-2 py-3">
                    <AlertCircle className="w-4 h-4 text-slate-300" />
                    <span className="text-xs text-slate-400 font-semibold">Pending Photos</span>
                  </div>
                ) : (
                  <div className="space-y-4">
                    {Object.entries(grouped).map(([photoType, docs]) => (
                      <div key={photoType}>
                        <div className="flex items-center gap-2 mb-2">
                          <PhotoTypeChip type={photoType} />
                          <span className="text-[10px] text-slate-400">{docs.length} file{docs.length !== 1 ? "s" : ""}</span>
                        </div>
                        <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 gap-2">
                          {docs.map(doc => {
                            const fileUrl = safeDocumentUrl(doc.filePath);
                            return (
                              <div key={doc.id} className="relative group aspect-square rounded-lg overflow-hidden border border-slate-200 bg-slate-50">
                                {isImg(doc) && fileUrl ? (
                                  <img src={fileUrl} alt="" className="w-full h-full object-cover" />
                                ) : (
                                  <div className="w-full h-full flex flex-col items-center justify-center gap-1 p-2">
                                    <File className="w-6 h-6 text-slate-300" />
                                    <span className="text-[9px] text-slate-400 text-center truncate w-full">{doc.originalFileName || "file"}</span>
                                  </div>
                                )}
                                <div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-1.5">
                                  {doc.filePath && (
                                    <button
                                      type="button"
                                      onClick={() => openExecutionDocument(doc.filePath, false, data.estimate?.id, false, doc.id ? Number(doc.id) : undefined).catch(err => alert(err?.message || "Could not open photo"))}
                                      className="p-1 bg-white/90 rounded text-slate-700 hover:bg-white"
                                      title="View"
                                    >
                                      <Eye className="w-3 h-3" />
                                    </button>
                                  )}
                                  <button type="button" onClick={() => deleteDoc(doc)} className="p-1 bg-white/90 rounded text-red-500 hover:bg-white" title="Delete">
                                    <Trash2 className="w-3 h-3" />
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
};

// ── Tab: WCC ──────────────────────────────────────────────────────────────────

const WccTab: React.FC<{
  data: ProjectData;
  token: string | null;
  onOpenUpload: () => void;
  onOpenWcc: (dc: DeliveryChallan, msg?: string) => void;
  onPreviewWcc: (dc: DeliveryChallan) => void;
  onGenerateWcc: (storeCode: string, storeId?: number | null) => void;
  onPrintWcc?: (dc: DeliveryChallan) => void;
  onRefresh: () => void;
}> = ({ data, token, onOpenUpload, onOpenWcc, onPreviewWcc, onGenerateWcc, onPrintWcc, onRefresh }) => {
  const { stores } = data;
  const [wccPickerOpen, setWccPickerOpen] = React.useState(false);
  const authHeader = { Authorization: `Bearer ${token}` };

  const totalWcc = stores.reduce((s, r) => s + r.stats.wccCount, 0);
  const totalSigned = stores.reduce((s, r) => s + r.stats.signedWccCount + r.stats.signedDcCount, 0);

  const deleteDoc = async (doc: ExecDoc) => {
    if (!confirm(`Delete ${doc.originalFileName || "this file"}?`)) return;
    try {
      await deleteExecutionDocument(token, doc.id);
      onRefresh();
    } catch (e: any) {
      alert(e?.message || "Delete failed.");
    }
  };

  const handleCreateWcc = () => {
    if (stores.length === 0) return;
    if (stores.length === 1) {
      const existing = stores[0].wccRecords[0] || stores[0].dcRecords[0];
      if (existing) onOpenWcc(existing);
      else onGenerateWcc(stores[0].storeCode, stores[0].storeId ?? null);
      return;
    }
    setWccPickerOpen(v => !v);
  };

  return (
    <div className="space-y-5">
      {/* Top bar */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <FileCheck2 className="w-4 h-4 text-blue-500" />
          <span className="font-black text-slate-800">WCC Status</span>
          <span className="px-2 py-0.5 rounded bg-blue-100 text-blue-700 text-[11px] font-black">{totalWcc} WCC</span>
          <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-700 text-[11px] font-black">{totalSigned} Signed</span>
        </div>
        <div className="flex items-center gap-2 relative">
          <div className="relative">
            <button
              type="button"
              onClick={handleCreateWcc}
              disabled={stores.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold bg-blue-600 border-blue-600 text-white hover:bg-blue-500 disabled:opacity-40"
            >
              <FilePlus className="w-3.5 h-3.5" /> Create WCC
            </button>
            {wccPickerOpen && stores.length > 1 && (
              <div className="absolute right-0 top-full mt-1 z-50 bg-white border border-slate-200 rounded-xl shadow-xl min-w-[200px] py-1">
                <p className="text-[10px] font-black uppercase tracking-wider text-slate-400 px-3 pt-2 pb-1">Select Store</p>
                {stores.map(s => (
                  <button
                    key={s.storeCode}
                    type="button"
                  onClick={() => {
                    setWccPickerOpen(false);
                    const existing = s.wccRecords[0] || s.dcRecords[0];
                    if (existing) onOpenWcc(existing);
                    else onGenerateWcc(s.storeCode, s.storeId ?? null);
                  }}
                  className="w-full text-left px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 flex items-center gap-2"
                >
                  <MapPin className="w-3 h-3 text-orange-400 shrink-0" />
                  <span>{s.storeName || s.storeCode}</span>
                  <Chip label={s.storeCode} />
                  {s.sapCode && <Chip label={`SAP: ${s.sapCode}`} />}
                  {(s.wccRecords.length > 0 || s.dcRecords.length > 0) && <span className="ml-auto text-[10px] text-blue-600 font-black">Edit</span>}
                </button>
                ))}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={onOpenUpload}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold bg-emerald-50 border-emerald-200 text-emerald-700 hover:bg-emerald-100"
          >
            <Upload className="w-3.5 h-3.5" /> Upload Signed WCC
          </button>
        </div>
      </div>

      {/* Per-store WCC status — compact table */}
      {stores.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-slate-400">
          <FileCheck2 className="w-8 h-8 mx-auto mb-2 opacity-30" />
          <p className="text-sm font-semibold">No stores found</p>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 border-b border-slate-200">
              <tr>
                <th className="text-left px-3 py-2 text-[11px] font-black uppercase tracking-wide text-slate-500 w-8">#</th>
                <th className="text-left px-3 py-2 text-[11px] font-black uppercase tracking-wide text-slate-500">Store</th>
                <th className="text-left px-3 py-2 text-[11px] font-black uppercase tracking-wide text-slate-500">WCC / DC</th>
                <th className="text-center px-3 py-2 text-[11px] font-black uppercase tracking-wide text-slate-500">WCC</th>
                <th className="text-center px-3 py-2 text-[11px] font-black uppercase tracking-wide text-slate-500">Signed</th>
                <th className="text-right px-3 py-2 text-[11px] font-black uppercase tracking-wide text-slate-500">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {stores.map((store, idx) => {
                const allDcs = [...store.wccRecords, ...store.dcRecords];
                const hasDcs = allDcs.length > 0;
                const hasSigned = store.signedWccDocuments.length > 0;
                return (
                  <tr key={store.id} className="hover:bg-slate-50/60 align-middle">
                    <td className="px-3 py-2 text-slate-400 font-mono">{idx + 1}</td>
                    <td className="px-3 py-2">
                      <div className="font-bold text-slate-800 leading-tight">{store.storeName || store.storeCode}</div>
                      <div className="text-[10px] text-slate-400 font-mono mt-0.5">{store.storeCode}{store.sapCode ? ` | SAP: ${store.sapCode}` : ""}</div>
                    </td>
                    <td className="px-3 py-2">
                      {hasDcs ? (
                        <div className="flex flex-wrap gap-1">
                          {allDcs.map(dc => (
                            <span key={dc.id} className="inline-flex items-center gap-1 font-mono font-bold text-slate-700 bg-slate-50 border border-slate-200 rounded px-1.5 py-0.5">
                              {dc.dcNumber}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="text-slate-400 italic">—</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-center">
                      {hasDcs ? (
                        <span className="inline-block px-2 py-0.5 rounded text-[10px] font-black bg-blue-100 text-blue-700">Done</span>
                      ) : (
                        <span className="inline-block px-2 py-0.5 rounded text-[10px] font-black bg-slate-100 text-slate-400">Pending</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-center">
                      {hasSigned ? (
                        <span className="inline-block px-2 py-0.5 rounded text-[10px] font-black bg-emerald-100 text-emerald-700">Uploaded</span>
                      ) : (
                        <span className="inline-block px-2 py-0.5 rounded text-[10px] font-black bg-amber-100 text-amber-700">Pending</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <div className="inline-flex items-center gap-1 justify-end">
                        {hasDcs ? (
                          allDcs.map(dc => (
                            <React.Fragment key={dc.id}>
                              <button type="button" onClick={() => onPreviewWcc(dc)} className="p-1 text-slate-400 hover:text-blue-600" title="View">
                                <Eye className="w-3.5 h-3.5" />
                              </button>
                              <button type="button" onClick={() => onOpenWcc(dc)} className="p-1 text-slate-400 hover:text-slate-700" title="Edit">
                                <Upload className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => (onPrintWcc ? onPrintWcc(dc) : onPreviewWcc(dc))}
                                className="p-1 text-slate-400 hover:text-slate-700"
                                title="Print"
                              >
                                <Printer className="w-3.5 h-3.5" />
                              </button>
                            </React.Fragment>
                          ))
                        ) : (
                          <button
                            type="button"
                            onClick={() => onGenerateWcc(store.storeCode, store.storeId ?? null)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border text-[11px] font-bold bg-blue-50 border-blue-200 text-blue-700 hover:bg-blue-100"
                          >
                            <FilePlus className="w-3 h-3" /> Generate
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

// ── Tab: Execution ────────────────────────────────────────────────────────────

const ExecutionTab: React.FC<{
  data: ProjectData;
  estimate: Estimate;
  token: string | null;
  packetRequirements?: InvoicePacketRequirements;
  onOpenWcc: (dc: DeliveryChallan, msg?: string) => void;
  onPreviewWcc: (dc: DeliveryChallan) => void;
  onGenerateWcc: (storeCode: string, storeId?: number | null) => void;
  onPrintWcc?: (dc: DeliveryChallan) => void;
  onRefresh: () => void;
}> = ({ data, estimate, token, packetRequirements, onOpenWcc, onPreviewWcc, onGenerateWcc, onPrintWcc, onRefresh }) => {
  const [selectedStore, setSelectedStore] = React.useState<ExecStoreRow | null>(null);
  const stores = data.stores;

  const totalPhotos = stores.reduce((s, r) => s + r.stats.photoCount, 0);
  const totalWcc = stores.reduce((s, r) => s + r.stats.wccCount, 0);
  const totalSigned = stores.reduce((s, r) => s + r.stats.signedWccCount + r.stats.signedDcCount, 0);
  const totalBilling = stores.filter(s => isStoreBillingReady(s, packetRequirements)).length;

  return (
    <div className="space-y-4">
      {/* Summary bar */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          { label: "Total Stores", val: stores.length, cls: "text-slate-700" },
          { label: "Photos", val: totalPhotos, cls: "text-blue-700" },
          { label: "WCC Generated", val: totalWcc, cls: "text-amber-700" },
          { label: "Billing Ready", val: totalBilling, cls: "text-emerald-700" },
        ].map(k => (
          <div key={k.label} className="bg-white border border-slate-200 rounded-xl px-4 py-3">
            <div className={`text-xl font-black ${k.cls}`}>{k.val}</div>
            <div className="text-[10px] text-slate-500 font-semibold mt-0.5">{k.label}</div>
          </div>
        ))}
      </div>

      {/* Stores table */}
      {stores.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-slate-400">
          <MapPin className="w-8 h-8 mx-auto mb-2 opacity-30" />
          <p className="text-sm font-semibold">No execution stores found</p>
          <p className="text-xs mt-1">Stores are created from the estimate's store grouping when execution begins.</p>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 border-b border-slate-200">
                <tr>
                  <th className="text-left px-4 py-3 text-[11px] font-black uppercase tracking-wide text-slate-500">Store</th>
                  <th className="text-center px-3 py-3 text-[11px] font-black uppercase tracking-wide text-slate-500">Photos</th>
                  <th className="text-center px-3 py-3 text-[11px] font-black uppercase tracking-wide text-slate-500">WCC</th>
                  <th className="text-center px-3 py-3 text-[11px] font-black uppercase tracking-wide text-slate-500">Signed WCC</th>
                  <th className="text-center px-3 py-3 text-[11px] font-black uppercase tracking-wide text-slate-500">Status</th>
                  <th className="text-right px-4 py-3 text-[11px] font-black uppercase tracking-wide text-slate-500">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {stores.map(row => {
                  const bs = statusBillingLabel(row, packetRequirements);
                  const hasPhotos = row.stats.photoCount > 0;
                  const hasWcc = (row.stats.wccCount + row.stats.dcCount) > 0;
                  const hasSigned = (row.stats.signedWccCount + row.stats.signedDcCount) > 0;
                  return (
                    <tr key={row.id} className="hover:bg-slate-50/60">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <MapPin className="w-3.5 h-3.5 text-orange-400 shrink-0" />
                          <div>
                            <div className="font-bold text-slate-800 text-xs">{row.storeName || row.storeCode}</div>
                            {row.storeCity && <div className="text-[10px] text-slate-400">{row.storeCity}{row.storeState ? `, ${row.storeState}` : ""}</div>}
                          </div>
                        </div>
                      </td>
                      <td className="px-3 py-3 text-center">
                        <span className={`inline-flex items-center justify-center w-7 h-7 rounded-full text-[11px] font-black ${hasPhotos ? "bg-blue-100 text-blue-700" : "bg-slate-100 text-slate-400"}`}>
                          {row.stats.photoCount}
                        </span>
                      </td>
                      <td className="px-3 py-3 text-center">
                        <span className={`inline-flex items-center justify-center w-7 h-7 rounded-full text-[11px] font-black ${hasWcc ? "bg-amber-100 text-amber-700" : "bg-slate-100 text-slate-400"}`}>
                          {row.stats.wccCount + row.stats.dcCount}
                        </span>
                      </td>
                      <td className="px-3 py-3 text-center">
                        <span className={`inline-flex items-center justify-center w-7 h-7 rounded-full text-[11px] font-black ${hasSigned ? "bg-emerald-100 text-emerald-700" : "bg-slate-100 text-slate-400"}`}>
                          {row.stats.signedWccCount + row.stats.signedDcCount}
                        </span>
                      </td>
                      <td className="px-3 py-3 text-center">
                        <Chip label={bs.label} cls={bs.cls} />
                      </td>
                      <td className="px-4 py-3 text-right">
                        <button
                          type="button"
                          onClick={() => setSelectedStore(row)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded border text-xs font-bold bg-white border-slate-200 text-slate-700 hover:bg-slate-50"
                        >
                          View <ChevronRight className="w-3 h-3" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {selectedStore && (
        <StoreDrawer
          row={selectedStore}
          estimate={estimate}
          token={token}
          onClose={() => setSelectedStore(null)}
          onOpenWcc={onOpenWcc}
          onPreviewWcc={onPreviewWcc}
          onGenerateWcc={onGenerateWcc}
          onPrintWcc={onPrintWcc}
          onRefresh={() => {
            setSelectedStore(null);
            onRefresh();
          }}
        />
      )}
    </div>
  );
};

// ── Tab: Documents ────────────────────────────────────────────────────────────

interface PendingTransportReceipt {
  key: string;
  file: File;
  storeKeys: string[]; // option keys of assigned stores (empty = unassigned)
  preview: string | null;
}

// A store's code can be NULL in the database; option values must be guaranteed
// non-empty and unique, so fall back to the store's database id.
const receiptStoreOptionKey = (s: { storeId: number | null; storeCode: string }): string =>
  s.storeCode || (s.storeId != null ? `id:${s.storeId}` : "");

const isSupportedTransportReceipt = (file: File) => {
  const extension = file.name.toLowerCase().split(".").pop() || "";
  return ["jpg", "jpeg", "png", "pdf"].includes(extension)
    && ["image/jpeg", "image/png", "application/pdf"].includes(file.type || `application/${extension}`);
};

const DocumentsTab: React.FC<{
  data: ProjectData;
  token: string | null;
  clients: Client[];
  stores: Store[];
  products: Product[];
  onPoUpload: (est: Estimate) => void;
  onRefresh: () => void;
  onOpenWcc?: (dc: DeliveryChallan, msg?: string) => void;
  onPreviewWcc?: (dc: DeliveryChallan) => void;
}> = ({ data, token, clients, stores, products, onPoUpload, onRefresh, onOpenWcc, onPreviewWcc }) => {
  const { estimate, projectDocuments } = data;
  const client = clients.find(c => c.id === estimate.clientId);
  const [uploading, setUploading] = React.useState(false);
  const [pendingReceipts, setPendingReceipts] = React.useState<PendingTransportReceipt[]>([]);
  const [receiptProgress, setReceiptProgress] = React.useState(0);
  const [receiptErrors, setReceiptErrors] = React.useState<string[]>([]);
  const [receiptZoneActive, setReceiptZoneActive] = React.useState(false);
  const [assigningDoc, setAssigningDoc] = React.useState<ExecDoc | null>(null);
  const [assignStoreKeys, setAssignStoreKeys] = React.useState<string[]>([]);
  const [assignSaving, setAssignSaving] = React.useState(false);
  const receiptInputRef = React.useRef<HTMLInputElement>(null);
  const receiptCameraInputRef = React.useRef<HTMLInputElement>(null);
  const receiptZoneRef = React.useRef<HTMLDivElement>(null);
  const authHeader = { Authorization: `Bearer ${token}` };

  const byType = (type: string) => projectDocuments.filter(d => d.documentType === type && d.status !== "deleted");
  const allRawDocs: ExecDoc[] = (data as any).allExecutionDocuments || projectDocuments;
  const transportDocs = allRawDocs.filter(d =>
    (d.documentType === "transport_receipt" || d.documentType === "transport_invoice") &&
    d.status !== "deleted"
  );
  const extraDocs = byType("extra");
  const allChallans = data.challans || [];
  const allSignedDocs = projectDocuments.filter(d => (d.documentType === "signed_wcc" || d.documentType === "signed_dc") && d.status !== "deleted");

  const scopedStores = React.useMemo(
    () => getEstimateScopedStores(estimate, data.items, stores),
    [estimate, data.items, stores]
  );
  const compliance = React.useMemo(
    () => evaluateTransportCompliance(estimate, data.items, allRawDocs, scopedStores, client),
    [estimate, data.items, allRawDocs, scopedStores, client]
  );
  // Only stores with an outstation transport requirement need receipts —
  // local / no-transport stores are never assignable.
  const outstationReqs = React.useMemo(
    () => compliance.requirements.filter(req => req.transportMode === "outstation" && (req.storeId != null || req.storeCode)),
    [compliance]
  );

  // Stores a receipt counts against, reading metadata.storeIds first with
  // fallback to the legacy single-store fields.
  const coveredStoresForDoc = (doc: ExecDoc) => {
    const meta = (doc.metadata && typeof doc.metadata === "object") ? doc.metadata : {};
    const metaIds = Array.isArray(meta.storeIds)
      ? (meta.storeIds as any[]).map((v: any) => Number(v)).filter((n: any) => Number.isFinite(n) && n > 0)
      : [];
    const matched = scopedStores.filter(s =>
      (s.storeId != null && metaIds.includes(Number(s.storeId)))
    );
    if (matched.length > 0) return matched;
    const singleId = meta.storeId != null ? Number(meta.storeId) : null;
    const singleCode = String(doc.storeCode || meta.storeCode || "").trim().toLowerCase();
    return scopedStores.filter(s =>
      (singleId != null && s.storeId === singleId) ||
      (singleCode && s.storeCode && s.storeCode.toLowerCase() === singleCode)
    );
  };

  const deleteDoc = async (doc: ExecDoc) => {
    if (!confirm(`Delete ${doc.originalFileName || "this file"}?`)) return;
    try {
      await deleteExecutionDocument(token, doc.id);
      onRefresh();
    } catch (e: any) {
      alert(e?.message || "Delete failed.");
    }
  };

  React.useEffect(() => () => {
    pendingReceipts.forEach(item => {
      if (item.preview) URL.revokeObjectURL(item.preview);
    });
  }, []);

  const addReceiptFiles = React.useCallback((files: File[]) => {
    const errors: string[] = [];
    const valid = files.filter(file => {
      if (!isSupportedTransportReceipt(file)) {
        errors.push(`${file.name}: use JPG, JPEG, PNG, or PDF.`);
        return false;
      }
      if (file.size > 10 * 1024 * 1024) {
        errors.push(`${file.name}: maximum size is 10 MB.`);
        return false;
      }
      return true;
    });
    setReceiptErrors(errors);
    setPendingReceipts(current => {
      const existingKeys = new Set([
        ...current.map(item => `${item.file.name}:${item.file.size}:${item.file.lastModified}`),
        ...transportDocs.map(doc => `${doc.originalFileName || ""}:${doc.fileSize || 0}:0`),
      ]);
      return [...current, ...valid.filter(file => {
        const key = `${file.name}:${file.size}:${file.lastModified}`;
        if (existingKeys.has(key)) return false;
        existingKeys.add(key);
        return true;
      }).map(file => ({
        key: `${file.name}-${file.size}-${file.lastModified}-${Math.random()}`,
        file,
        // Exactly one outstation store needing a receipt → assign it upfront;
        // otherwise the checkboxes start empty (or stay hidden when none).
        storeKeys:
          outstationReqs.length === 1
            ? [receiptStoreOptionKey(outstationReqs[0])].filter(Boolean)
            : [],
        preview: URL.createObjectURL(file),
      }))];
    });
  }, [transportDocs, outstationReqs]);

  const removePendingReceipt = (key: string) => {
    setPendingReceipts(current => {
      const item = current.find(entry => entry.key === key);
      if (item?.preview) URL.revokeObjectURL(item.preview);
      return current.filter(entry => entry.key !== key);
    });
  };

  const uploadTransportReceipts = async () => {
    if (pendingReceipts.length === 0) return;
    if (outstationReqs.length > 0 && pendingReceipts.some(item => item.storeKeys.length === 0)) {
      setReceiptErrors(["Select at least one store for every receipt before uploading — tick all stores a consolidated bill covers."]);
      return;
    }
    setUploading(true);
    setReceiptErrors([]);
    setReceiptProgress(0);
    const errors: string[] = [];

    for (let index = 0; index < pendingReceipts.length; index += 1) {
      const { file, storeKeys } = pendingReceipts[index];
      const stores = storeKeys
        .map(key => outstationReqs.find(req => receiptStoreOptionKey(req) === key))
        .filter((req): req is typeof outstationReqs[number] => Boolean(req));
      if (outstationReqs.length > 0 && stores.length === 0) {
        errors.push(`${file.name}: no valid store assigned.`);
        continue;
      }
      const primary = stores[0];
      try {
        const storeIds = stores.map(s => s.storeId).filter((id): id is number => id != null);
        const meta: any = stores.length === 0 ? {} : {
          ...(storeIds.length > 0 ? { storeIds } : {}),
          ...(stores.length === 1
            ? {
                storeId: primary.storeId,
                ...(primary.storeCode ? { storeCode: primary.storeCode } : {}),
                storeName: primary.storeName ?? "",
              }
            : { storeNames: stores.map(s => s.storeName).filter(Boolean) }),
        };

        if (isBoltMode) {
          const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
          const pathSegment = stores.length === 0
            ? "untagged"
            : (primary.storeCode || (primary.storeId != null ? `store-${primary.storeId}` : "")).replace(/[^a-zA-Z0-9_-]/g, "-");
          const storagePath = `estimate-${estimate.id}/transport/${pathSegment}/${Date.now()}-${safeName}`;
          const { storagePath: saved } = await uploadToStorage("execution-documents", storagePath, file);
          await registerExecutionDocument(token, {
            estimateId: estimate.id,
            storeCode: stores.length === 1 ? (primary.storeCode || "") : "",
            documentType: "transport_receipt",
            filePath: saved,
            originalFileName: file.name,
            mimeType: file.type || null,
            fileSize: file.size || null,
            uploadedVia: "project_workspace",
            companyId: estimate.companyId || (estimate as any).company_id || getActiveCompanyId(),
            metadata: meta,
          });
        } else {
          const fd = new FormData();
          fd.append("file", file);
          if (stores.length === 1 && primary.storeCode) fd.append("storeCode", primary.storeCode);
          fd.append("metadata", JSON.stringify(meta));
          const res = await fetch(`/api/projects/${estimate.id}/transport-receipt`, {
            method: "POST",
            headers: authHeader,
            body: fd,
          });
          if (!res.ok) throw new Error("Upload failed");
        }
      } catch {
        errors.push(`${file.name}: upload failed.`);
      }
      setReceiptProgress(Math.round(((index + 1) / pendingReceipts.length) * 100));
    }

    pendingReceipts.forEach(item => {
      if (item.preview) URL.revokeObjectURL(item.preview);
    });
    setPendingReceipts([]);
    setUploading(false);
    setReceiptErrors(errors);
    onRefresh();
  };

  const saveStoreAssignment = async () => {
    if (!assigningDoc) return;
    const stores = assignStoreKeys
      .map(key => outstationReqs.find(req => receiptStoreOptionKey(req) === key))
      .filter((req): req is typeof outstationReqs[number] => Boolean(req));
    if (stores.length === 0 || stores.length !== assignStoreKeys.length) {
      setReceiptErrors(["Select at least one store to assign."]);
      return;
    }
    setAssignSaving(true);
    try {
      const existingMeta = (assigningDoc.metadata && typeof assigningDoc.metadata === "object") ? assigningDoc.metadata : {};
      const storeIds = stores.map(s => s.storeId).filter((id): id is number => id != null);
      const nextMeta: any = { ...existingMeta, ...(storeIds.length > 0 ? { storeIds } : {}) };
      if (stores.length === 1) {
        // Single store keeps the legacy fields so older views keep working.
        nextMeta.storeId = stores[0].storeId;
        if (stores[0].storeCode) nextMeta.storeCode = stores[0].storeCode;
        else delete nextMeta.storeCode;
        nextMeta.storeName = stores[0].storeName ?? "";
        delete nextMeta.storeNames;
      } else {
        delete nextMeta.storeId;
        delete nextMeta.storeCode;
        nextMeta.storeNames = stores.map(s => s.storeName).filter(Boolean);
      }
      await updateExecutionDocumentMetadata(token, Number(assigningDoc.id), {
        storeCode: stores.length === 1 ? (stores[0].storeCode || "") : "",
        metadata: nextMeta,
      });
      setAssigningDoc(null);
      setAssignStoreKeys([]);
      onRefresh();
    } catch (e: any) {
      setReceiptErrors([e?.message || "Failed to assign store."]);
    } finally {
      setAssignSaving(false);
    }
  };

  const uploadExtra = async (file: File) => {
    setUploading(true);
    try {
      let filePath: string;
      let fileName = file.name;

      if (isBoltMode) {
        const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
        const storagePath = `estimate-${estimate.id}/extra/${Date.now()}-${safeName}`;
        const { storagePath: saved } = await uploadToStorage("execution-documents", storagePath, file);
        filePath = saved;
      } else {
        const fd = new FormData();
        fd.append("file", file);
        const upRes = await fetch("/api/operations/upload", { method: "POST", headers: authHeader, body: fd });
        if (!upRes.ok) throw new Error("Upload failed");
        const data = await upRes.json();
        filePath = data.filePath;
        fileName = data.fileName || file.name;
      }

      await registerExecutionDocument(token, {
        estimateId: estimate.id,
        storeCode: "",
        documentType: "extra",
        filePath,
        originalFileName: fileName,
        mimeType: file.type || null,
        fileSize: file.size || null,
        uploadedVia: "project_workspace",
        companyId: estimate.companyId || (estimate as any).company_id || getActiveCompanyId(),
      });
      onRefresh();
    } catch (e: any) {
      alert(e?.message || "Upload failed.");
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* 1. Estimate */}
      <div className="bg-white border border-slate-200 rounded-xl p-5">
        <SectionTitle>Estimate</SectionTitle>
        <div className="flex items-center gap-3 py-2">
          <FileText className="w-4 h-4 text-slate-400" />
          <span className="text-sm font-bold text-slate-700">{estimate.estimateNumber} — {estimate.title}</span>
          <div className="ml-auto flex items-center gap-1.5">
            {isBoltMode ? (
              <button type="button" onClick={() => window.print()} className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border text-xs font-bold bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100">
                <Eye className="w-3.5 h-3.5" /> Print / PDF
              </button>
            ) : (
              <a href={`/api/operations/estimates/${estimate.id}/pdf`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border text-xs font-bold bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100">
                <Eye className="w-3.5 h-3.5" /> View PDF
              </a>
            )}
            <button
              type="button"
              onClick={async () => {
                if (isBoltMode) {
                  const { fetchEstimateItems: fetchItems } = await import("../../../lib/api");
                  const { exportEstimateToExcel } = await import("../utils/exportHelpers");
                  const items = await fetchItems(token, estimate.id);
                  await exportEstimateToExcel(estimate, items, client?.name, undefined, stores, products);
                } else {
                  window.open(`/api/operations/estimates/export/xlsx/${estimate.id}`, "_blank");
                }
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border text-xs font-bold bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100"
            >
              <Download className="w-3.5 h-3.5" /> Excel
            </button>
          </div>
        </div>
      </div>

      {/* 2. Transport Receipts */}
      <div className="bg-white border border-slate-200 rounded-xl p-5">
        <SectionTitle action={<span className="text-[10px] font-bold text-slate-400">JPG, JPEG, PNG, PDF · max 10 MB</span>}>
          Transport Receipts ({transportDocs.length})
        </SectionTitle>

        {/* Outstation Transport Requirement Reminder (if applicable) */}
        {compliance.isAblbl && compliance.hasOutstation && (
          <div className={`rounded-lg border p-4 mb-4 ${
            compliance.pendingCount > 0 ? "border-amber-300 bg-amber-50/80" : "border-emerald-200 bg-emerald-50/80"
          }`}>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Truck className={`w-4 h-4 ${compliance.pendingCount > 0 ? "text-amber-600" : "text-emerald-600"}`} />
                <h4 className="text-xs font-bold text-slate-800">
                  Outstation Transportation — Transport Receipts
                </h4>
              </div>
              <span className={`px-2 py-0.5 rounded text-[11px] font-bold ${
                compliance.pendingCount === 0
                  ? "bg-emerald-100 text-emerald-800 border border-emerald-300"
                  : "bg-amber-100 text-amber-900 border border-amber-300"
              }`}>
                {compliance.pendingCount === 0 ? "Uploaded ✓" : `${compliance.pendingCount} Pending`}
              </span>
            </div>

            <div className="mt-3 divide-y divide-slate-100 border border-slate-200 rounded-lg bg-white overflow-hidden text-xs">
              {compliance.requirements.map(req => {
                if (req.transportMode !== "outstation") return null;
                return (
                  <div key={req.storeCode || req.storeName || "main"} className="p-3 flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-slate-800">{req.storeName}</span>
                        {req.storeCode && <span className="font-mono text-[11px] text-slate-500">({req.storeCode})</span>}
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase ${
                          req.status === "Uploaded"
                            ? "bg-emerald-100 text-emerald-800"
                            : "bg-rose-100 text-rose-800"
                        }`}>
                          {req.status === "Uploaded" ? "Uploaded ✓" : "Pending"}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        {req.origin} → {req.destination} {req.distanceKm ? `· ${req.distanceKm} KM` : ""} {req.transportAmount ? `· ₹${req.transportAmount.toLocaleString("en-IN")}` : ""}
                      </p>
                      {req.status === "Pending" && (
                        <p className="text-[11px] text-rose-600 font-semibold mt-0.5">
                          Transport Receipt not attached
                        </p>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div
          ref={receiptZoneRef}
          tabIndex={0}
          onPaste={event => {
            const files = Array.from(event.clipboardData.items)
              .filter(item => item.kind === "file")
              .map(item => item.getAsFile())
              .filter((file): file is File => Boolean(file));
            if (files.length > 0) {
              event.preventDefault();
              addReceiptFiles(files);
            }
          }}
          onDrop={event => {
            event.preventDefault();
            setReceiptZoneActive(false);
            addReceiptFiles(Array.from(event.dataTransfer.files));
          }}
          onDragOver={event => { event.preventDefault(); setReceiptZoneActive(true); }}
          onDragLeave={() => setReceiptZoneActive(false)}
          onFocus={() => setReceiptZoneActive(true)}
          onBlur={() => setReceiptZoneActive(false)}
          className={`rounded-xl border-2 border-dashed p-5 text-center outline-none transition ${receiptZoneActive ? "border-blue-400 bg-blue-50" : "border-slate-200 bg-slate-50/60"}`}
        >
          <Truck className="w-7 h-7 mx-auto text-blue-400 mb-2" />
          <p className="text-sm font-bold text-slate-700">Drop receipts here or paste with Cmd+V / Ctrl+V</p>
          <p className="text-[11px] text-slate-400 mt-1">Click a button to choose files or capture a receipt from your phone.</p>
          <div className="flex flex-wrap justify-center gap-2 mt-3">
            <button
              type="button"
              disabled={uploading}
              onClick={() => receiptInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border text-xs font-bold bg-white border-slate-200 text-slate-700 hover:bg-slate-100 disabled:opacity-50"
            >
              <Upload className="w-3.5 h-3.5" /> Choose files
            </button>
            <button
              type="button"
              disabled={uploading}
              onClick={() => receiptCameraInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border text-xs font-bold bg-blue-50 border-blue-200 text-blue-700 hover:bg-blue-100 disabled:opacity-50"
            >
              <Camera className="w-3.5 h-3.5" /> Take photo
            </button>
            <input
              ref={receiptInputRef}
              type="file"
              accept=".jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf"
              multiple
              className="hidden"
              onChange={event => {
                addReceiptFiles(Array.from(event.target.files || []));
                event.target.value = "";
              }}
            />
            <input
              ref={receiptCameraInputRef}
              type="file"
              accept="image/jpeg,image/png"
              capture="environment"
              className="hidden"
              onChange={event => {
                addReceiptFiles(Array.from(event.target.files || []));
                event.target.value = "";
              }}
            />
          </div>
        </div>

        {pendingReceipts.length > 0 && (
          <div className="mt-4 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-bold text-slate-600">
              <span>{pendingReceipts.length} receipt{pendingReceipts.length === 1 ? "" : "s"} ready</span>
              <button
                type="button"
                disabled={uploading}
                onClick={uploadTransportReceipts}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
              >
                <Upload className="w-3.5 h-3.5" /> {uploading ? `Uploading ${receiptProgress}%` : "Upload receipts"}
              </button>
            </div>
            {uploading && (
              <div className="h-1.5 rounded-full bg-slate-100 overflow-hidden">
                <div className="h-full bg-blue-600 transition-all" style={{ width: `${receiptProgress}%` }} />
              </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {pendingReceipts.map(item => (
                <div key={item.key} className="flex items-center gap-2 rounded-lg border border-slate-200 p-2">
                  <div className="w-12 h-12 rounded overflow-hidden bg-slate-50 flex items-center justify-center shrink-0">
                    {item.preview && item.file.type.startsWith("image/") ? (
                      <img src={item.preview} alt="" className="w-full h-full object-cover" />
                    ) : item.preview ? (
                      <iframe src={item.preview} title={item.file.name} className="w-full h-full pointer-events-none" />
                    ) : (
                      <FileText className="w-5 h-5 text-slate-400" />
                    )}
                  </div>
                  <div className="flex-1 min-w-0 space-y-1">
                    <span className="text-xs font-semibold text-slate-700 truncate block" title={item.file.name}>{item.file.name}</span>
                    {outstationReqs.length > 0 ? (
                      <div className={`rounded border p-1.5 space-y-0.5 ${item.storeKeys.length > 0 ? "border-slate-200 bg-white" : "border-red-300 bg-red-50/40"}`}>
                        {outstationReqs.map(req => {
                          const key = receiptStoreOptionKey(req);
                          const checked = item.storeKeys.includes(key);
                          return (
                            <label key={key || `idx-${req.storeId ?? req.storeName}`} className="flex items-center gap-1.5 px-0.5 py-0.5 text-[11px] font-medium text-slate-700 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={uploading}
                                onChange={e => setPendingReceipts(current => current.map(entry => entry.key === item.key ? { ...entry, storeKeys: e.target.checked ? [...entry.storeKeys, key] : entry.storeKeys.filter(k => k !== key) } : entry))}
                                className="accent-blue-600"
                              />
                              {req.storeName}{req.storeCode ? ` (${req.storeCode})` : ""}
                            </label>
                          );
                        })}
                        <p className="text-[10px] text-slate-400 px-0.5">Tick every store this receipt covers.</p>
                      </div>
                    ) : (
                      <span className="text-[10px] text-slate-400">No outstation store requirement</span>
                    )}
                  </div>
                  <button type="button" disabled={uploading} onClick={() => removePendingReceipt(item.key)} className="p-1 text-red-400 hover:text-red-600 disabled:opacity-50" title="Remove from upload queue"><X className="w-3.5 h-3.5" /></button>
                </div>
              ))}
            </div>
            {outstationReqs.length > 0 && pendingReceipts.some(item => item.storeKeys.length === 0) && (
              <p className="text-[11px] text-rose-600 font-semibold">
                Select at least one store for every receipt before uploading.
              </p>
            )}
          </div>
        )}
        {receiptErrors.length > 0 && (
          <div className="mt-3 rounded-lg border border-red-200 bg-red-50 p-2 text-xs text-red-700 space-y-1">
            {receiptErrors.map(error => <p key={error}>{error}</p>)}
          </div>
        )}
        {transportDocs.length > 0 ? (
          <div className="mt-5 space-y-1.5">
            {transportDocs.map(doc => {
              const covered = coveredStoresForDoc(doc);
              const isUntagged = covered.length === 0;
              return (
                <div key={doc.id}>
                  <DocRow
                    doc={doc}
                    token={token}
                    onDelete={deleteDoc}
                    classificationBadge={
                      covered.length > 0 ? (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-600 border border-slate-200 shrink-0" title="Stores this receipt counts against">
                          {covered.length === 1
                            ? `${covered[0].storeName}${covered[0].storeCode ? ` (${covered[0].storeCode})` : ""}`
                            : `${covered.map(s => s.storeName).join(", ")} (${covered.length} stores)`}
                        </span>
                      ) : (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-50 text-amber-700 border border-amber-300 shrink-0" title="This receipt is not counted against any store yet">
                          No store assigned
                        </span>
                      )
                    }
                    classificationAction={
                      outstationReqs.length > 0 ? (
                        <button
                          type="button"
                          onClick={() => {
                            const coveredKeys = new Set(coveredStoresForDoc(doc).map(s => receiptStoreOptionKey(s)));
                            setAssigningDoc(doc);
                            setAssignStoreKeys(Array.from(coveredKeys));
                          }}
                          className="px-2 py-1 rounded border text-[10px] font-bold bg-blue-50 border-blue-200 text-blue-700 hover:bg-blue-100 shrink-0"
                        >
                          {isUntagged ? "Assign store" : "Edit stores"}
                        </button>
                      ) : undefined
                    }
                  />
                </div>
              );
            })}
          </div>
        ) : (
          <p className="text-xs text-slate-400 py-3">No transport receipts uploaded. Upload courier receipts, LR copies, or dispatch proofs here.</p>
        )}

        {assigningDoc && (
          <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/50 backdrop-blur-sm px-4" onClick={e => { if (e.target === e.currentTarget) setAssigningDoc(null); }}>
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6">
              <h3 className="text-sm font-black text-slate-900 mb-1">Assign stores to receipt</h3>
              <p className="text-xs text-slate-500 mb-1 truncate" title={assigningDoc.originalFileName || ""}>
                {assigningDoc.originalFileName || "Receipt"}
              </p>
              <p className="text-[11px] text-slate-400 mb-3">
                Only stores with an outstation transport requirement are listed. Tick every store this receipt covers — one consolidated bill can satisfy several stores.
              </p>
              <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 mb-4 max-h-64 overflow-y-auto">
                {outstationReqs.map(req => {
                  const key = receiptStoreOptionKey(req);
                  const checked = assignStoreKeys.includes(key);
                  const reqDocId = req.receiptDoc?.id != null ? Number(req.receiptDoc.id) : null;
                  return (
                    <label key={key || `idx-${req.storeId ?? req.storeName}`} className="flex items-center gap-2.5 px-3 py-2.5 text-xs font-medium text-slate-700 cursor-pointer hover:bg-slate-50">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={assignSaving}
                        onChange={e => setAssignStoreKeys(current => e.target.checked ? [...current, key] : current.filter(k => k !== key))}
                        className="accent-blue-600 w-4 h-4"
                      />
                      <span className="flex-1">
                        <span className="font-bold">{req.storeName}</span>
                        {req.storeCode && <span className="font-mono text-[11px] text-slate-500"> ({req.storeCode})</span>}
                      </span>
                      {req.status === "Uploaded" && reqDocId != null && reqDocId !== Number(assigningDoc.id) && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-100 text-emerald-800">Covered by another receipt</span>
                      )}
                    </label>
                  );
                })}
                {outstationReqs.length === 0 && (
                  <p className="px-3 py-3 text-xs text-slate-400">No outstation transport requirements for this project.</p>
                )}
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setAssigningDoc(null)}
                  disabled={assignSaving}
                  className="px-4 py-2 rounded-lg border border-slate-200 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={saveStoreAssignment}
                  disabled={assignStoreKeys.length === 0 || assignSaving}
                  title={assignStoreKeys.length === 0 ? "Tick at least one store" : undefined}
                  className="px-4 py-2 rounded-lg bg-blue-600 text-white text-xs font-bold hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {assignSaving ? "Saving…" : "Save Assignment"}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 3. Delivery Challans / WCC */}
      <div className="bg-white border border-slate-200 rounded-xl p-5">
        <SectionTitle action={
          <span className="text-xs text-slate-400 font-bold">
            {allChallans.length} generated · {allSignedDocs.length} signed
          </span>
        }>
          Delivery Challans / WCC ({allChallans.length})
        </SectionTitle>

        {allChallans.length > 0 || allSignedDocs.length > 0 ? (
          <div className="space-y-2 mt-2">
            {allChallans.map(dc => {
              const dcStoreCode = (dc as any).storeCode || (dc.metadata as any)?.storeCode || "";
              const dcStoreName = (dc as any).storeName || (dc.metadata as any)?.storeName || (dc.metadata as any)?.title || "Delivery Challan / WCC";
              const matchingSigned = allSignedDocs.find(
                d => d.deliveryChallanId === dc.id || (dcStoreCode && d.storeCode && d.storeCode.toLowerCase() === dcStoreCode.toLowerCase())
              );
              return (
                <div key={dc.id} className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-lg border border-slate-200 bg-slate-50/50 hover:bg-slate-50 transition text-xs">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="p-1.5 rounded-md bg-blue-50 text-blue-700">
                      <FileCheck2 className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-slate-800 font-mono">{dc.dcNumber || `DC #${dc.id}`}</span>
                        {dcStoreCode && <span className="text-[10px] font-mono text-slate-500">({dcStoreCode})</span>}
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                          dc.status === "completed" || dc.status === "signed" ? "bg-emerald-100 text-emerald-800" : "bg-blue-100 text-blue-800"
                        }`}>
                          {dc.status || "active"}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-500 mt-0.5 truncate">
                        {dcStoreName}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {matchingSigned && (
                      <button
                        type="button"
                        onClick={() => openExecutionDocument(matchingSigned.filePath, false, estimate.id, false, matchingSigned.id ? Number(matchingSigned.id) : undefined).catch(() => alert("Signed document not found"))}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 font-bold text-xs"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" /> Signed Copy
                      </button>
                    )}
                    {onPreviewWcc && (
                      <button
                        type="button"
                        onClick={() => onPreviewWcc(dc)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 font-bold text-xs"
                      >
                        <Eye className="w-3.5 h-3.5" /> View / Print
                      </button>
                    )}
                    {onOpenWcc && (
                      <button
                        type="button"
                        onClick={() => onOpenWcc(dc)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 font-bold text-xs"
                      >
                        <ExternalLink className="w-3.5 h-3.5" /> Open
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="text-xs text-slate-400 py-2">No delivery challans or WCCs generated yet.</p>
        )}
      </div>

      {/* 4. Purchase Order */}
      <div className="bg-white border border-slate-200 rounded-xl p-5">
        <SectionTitle action={
          <button type="button" onClick={() => onPoUpload(estimate)} className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border text-xs font-bold bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100">
            <Upload className="w-3.5 h-3.5" /> {estimate.poFilePath ? "Replace PO" : "Upload PO"}
          </button>
        }>
          Purchase Order
        </SectionTitle>
        {estimate.poFilePath ? (
          <div className="flex items-center gap-3 py-2">
            <FileText className="w-4 h-4 text-purple-400" />
            <span className="text-sm font-bold text-slate-700">PO {estimate.poNumber || "—"}</span>
            <button type="button" onClick={() => openExecutionDocument(estimate.poFilePath!, false, estimate.id, true).catch(() => alert("Purchase Order not found"))} className="ml-auto inline-flex items-center gap-1 px-2.5 py-1.5 rounded border text-xs font-bold bg-purple-50 border-purple-200 text-purple-700 hover:bg-purple-100">
              <Eye className="w-3.5 h-3.5" /> View PO
            </button>
          </div>
        ) : (
          <p className="text-xs text-slate-400 py-2">
            {estimate.poNumber
              ? `PO number: ${estimate.poNumber} — file not uploaded yet.`
              : "No PO received yet. PO is optional — execution can proceed without it."
            }
          </p>
        )}
      </div>

      {/* 5. Other Documents */}
      <div className="bg-white border border-slate-200 rounded-xl p-5">
        <SectionTitle action={
          <label className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded border text-xs font-bold cursor-pointer transition ${uploading ? "opacity-60 pointer-events-none" : "bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100"}`}>
            <FileUp className="w-3.5 h-3.5" />
            Add Document
            <input
              type="file"
              accept=".pdf,.doc,.docx,.xls,.xlsx,image/*"
              className="hidden"
              disabled={uploading}
              onChange={e => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) uploadExtra(file);
              }}
            />
          </label>
        }>
          Other Documents ({extraDocs.length})
        </SectionTitle>
        {extraDocs.length > 0 ? (
          <div className="space-y-1.5">
            {extraDocs.map(doc => <DocRow key={doc.id} doc={doc} token={token} onDelete={deleteDoc} />)}
          </div>
        ) : (
          <p className="text-xs text-slate-400 py-2">Attach any other client documents here.</p>
        )}
      </div>
    </div>
  );
};

// ── Tab: Invoice ──────────────────────────────────────────────────────────────

const InvoiceTab: React.FC<{
  data: ProjectData;
  token: string | null;
  onOpenInvoice: () => void;
  onRefresh: () => void;
}> = ({ data, token, onOpenInvoice, onRefresh }) => {
  const inv = data.invoices[0] || null;
  const [recording, setRecording] = React.useState(false);
  const authHeader = { Authorization: `Bearer ${token}` };

  const recordPayment = async () => {
    if (!inv) return;
    const amount = prompt(`Record payment for ${inv.invoiceNumber}.\n\nEnter amount received (₹):`);
    if (amount === null) return;
    const amt = parseFloat(amount);
    if (isNaN(amt) || amt <= 0) { alert("Invalid amount."); return; }
    setRecording(true);
    try {
      const payload = {
        type: "receipt",
        invoiceId: inv.id,
        amount: amt,
        date: new Date().toISOString(),
        method: "bank_transfer",
        allocatedInvoices: [{ invoiceId: inv.id, amount: amt }],
      };
      if (isBoltMode) {
        const { createPayment } = await import("../../../lib/api");
        await createPayment(token, payload);
      } else {
        const res = await fetch("/api/finance/payments", {
          method: "POST",
          headers: { ...authHeader, "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!res.ok) { const j = await res.json().catch(() => ({})); alert(j.message || "Failed to record payment"); return; }
      }
      onRefresh();
    } finally {
      setRecording(false);
    }
  };

  if (!inv) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-8 text-center">
        <IndianRupee className="w-10 h-10 mx-auto text-slate-300 mb-3" />
        <h3 className="font-bold text-slate-700 mb-1">No Invoice Raised</h3>
        <p className="text-xs text-slate-500 mb-4">Create an invoice when the project is ready for billing.</p>
        <button
          type="button"
          onClick={onOpenInvoice}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border text-sm font-bold bg-orange-50 border-orange-200 text-orange-700 hover:bg-orange-100"
        >
          <FilePlus className="w-4 h-4" /> Create Invoice
        </button>
      </div>
    );
  }

  const outstanding = Number(inv.balanceAmount ?? (inv.totalAmount - (inv.paidAmount || 0)));
  const isPaid = inv.status === "paid";
  const dueDate = validDate(inv.dueDate);

  return (
    <div className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="font-mono font-black text-slate-900">{inv.invoiceNumber}</span>
            <StatusBadge status={inv.status} />
          </div>
          <div className="flex items-center gap-2">
            <a
              href={`/invoice-packet?id=${inv.id}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded border text-xs font-bold bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100"
            >
              <Eye className="w-3.5 h-3.5" /> View
            </a>
            <button type="button" onClick={onOpenInvoice} className="inline-flex items-center gap-1 px-3 py-1.5 rounded border text-xs font-bold bg-white border-slate-200 text-slate-700 hover:bg-slate-100">
              Edit
            </button>
          </div>
        </div>
        <div className="p-5 grid grid-cols-2 md:grid-cols-3 gap-4">
          <div>
            <p className="text-[10px] uppercase tracking-wider font-black text-slate-400">Invoice Date</p>
            <p className="text-sm font-bold text-slate-800 mt-0.5">{fmtDate(inv.date)}</p>
          </div>
          <div>
            <p className="text-[10px] uppercase tracking-wider font-black text-slate-400">Due Date</p>
            <p className={`text-sm font-bold mt-0.5 ${!isPaid && dueDate && dueDate < new Date() ? "text-red-600" : "text-slate-800"}`}>
              {fmtDate(inv.dueDate)}
            </p>
          </div>
          <div>
            <p className="text-[10px] uppercase tracking-wider font-black text-slate-400">Invoice Amount</p>
            <p className="text-sm font-mono font-bold text-slate-900 mt-0.5">{fmtCur(inv.totalAmount)}</p>
          </div>
          {(inv.transportCost && inv.transportCost > 0) ? <div>
            <p className="text-[10px] uppercase tracking-wider font-black text-slate-400">Transport Cost</p>
            <p className="text-sm font-mono font-bold text-slate-800 mt-0.5">{fmtCur(inv.transportCost)}</p>
          </div> : null}
          <div>
            <p className="text-[10px] uppercase tracking-wider font-black text-slate-400">Amount Received</p>
            <p className="text-sm font-mono font-bold text-emerald-700 mt-0.5">{fmtCur(inv.paidAmount)}</p>
          </div>
          <div>
            <p className="text-[10px] uppercase tracking-wider font-black text-slate-400">Outstanding</p>
            <p className={`text-sm font-mono font-bold mt-0.5 ${outstanding > 0 ? "text-red-600" : "text-emerald-700"}`}>{fmtCur(outstanding)}</p>
          </div>
          {inv.remarks && (
            <div className="col-span-2 md:col-span-3">
              <p className="text-[10px] uppercase tracking-wider font-black text-slate-400">Remarks</p>
              <p className="text-xs text-slate-700 mt-0.5">{inv.remarks}</p>
            </div>
          )}
        </div>
        {!isPaid && (
          <div className="px-5 pb-4 flex items-center gap-2">
            <button
              type="button"
              onClick={recordPayment}
              disabled={recording}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border text-sm font-bold bg-emerald-50 border-emerald-200 text-emerald-700 hover:bg-emerald-100 disabled:opacity-50"
            >
              <CheckCircle2 className="w-4 h-4" />
              {recording ? "Recording…" : "Record Payment"}
            </button>
            <a href={`/invoice-packet?id=${inv.id}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border text-sm font-bold bg-white border-slate-200 text-slate-700 hover:bg-slate-50">
              <Printer className="w-4 h-4" /> Print Invoice
            </a>
          </div>
        )}
      </div>
    </div>
  );
};

// ── Tab: Activity ─────────────────────────────────────────────────────────────

const ActivityTab: React.FC<{
  estimateId: number;
  token: string | null;
}> = ({ estimateId, token }) => {
  const [entries, setEntries] = React.useState<AuditEntry[]>([]);
  const [loading, setLoading] = React.useState(true);

  React.useEffect(() => {
    setLoading(true);
    fetch(`/api/projects/${estimateId}/activity`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(r => r.ok ? r.json() : [])
      .then(setEntries)
      .catch(() => setEntries([]))
      .finally(() => setLoading(false));
  }, [estimateId, token]);

  const entityIcon = (type: string) => {
    if (type === "invoice") return <IndianRupee className="w-3.5 h-3.5" />;
    if (type === "delivery_challan") return <FileCheck2 className="w-3.5 h-3.5" />;
    if (type === "execution_document") return <FileUp className="w-3.5 h-3.5" />;
    if (type === "estimate") return <FileText className="w-3.5 h-3.5" />;
    return <ActivityIcon className="w-3.5 h-3.5" />;
  };

  if (loading) return <div className="text-center py-12 text-slate-400 text-sm">Loading activity…</div>;

  if (entries.length === 0) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-slate-400">
        <ActivityIcon className="w-8 h-8 mx-auto mb-2 opacity-30" />
        <p className="text-sm font-semibold">No activity recorded yet</p>
      </div>
    );
  }

  return (
    <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
      <div className="divide-y divide-slate-100">
        {entries.map((entry) => (
          <div key={entry.id} className="flex items-start gap-3 px-5 py-3.5 hover:bg-slate-50/60">
            <div className="mt-0.5 w-6 h-6 rounded-full bg-slate-100 flex items-center justify-center text-slate-500 shrink-0">
              {entityIcon(entry.entityType)}
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-xs font-semibold text-slate-800">{actionLabel(entry)}</p>
              <p className="text-[10px] text-slate-400 mt-0.5">{entry.userName || "system"} · {fmtDateTime(entry.createdAt)}</p>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

// ── Quick Action Bar ──────────────────────────────────────────────────────────

const QuickActionBar: React.FC<{
  estimate: Estimate;
  data: ProjectData | null;
  invoiceReadiness?: InvoiceReadinessResult | null;
  onOpenUpload: (mode: UploadMode) => void;
  onGenerateWcc: (storeCode: string, storeId?: number | null) => void;
  onOpenWcc: (dc: DeliveryChallan, msg?: string) => void;
  onOpenInvoice: () => void;
}> = ({ estimate, data, invoiceReadiness, onOpenUpload, onGenerateWcc, onOpenWcc, onOpenInvoice }) => {
  const [wccPickerOpen, setWccPickerOpen] = React.useState(false);
  const stores = data?.stores ?? [];

  const handleCreateWcc = () => {
    if (stores.length === 0) return;
    if (stores.length === 1) {
      const existing = stores[0].wccRecords[0] || stores[0].dcRecords[0];
      if (existing) onOpenWcc(existing);
      else onGenerateWcc(stores[0].storeCode, stores[0].storeId ?? null);
      return;
    }
    setWccPickerOpen(v => !v);
  };

  // Close picker on outside click
  React.useEffect(() => {
    if (!wccPickerOpen) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest("[data-wcc-picker]")) setWccPickerOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [wccPickerOpen]);

  return (
    <div className="mb-4 bg-white border border-slate-200/80 rounded-xl px-4 py-3 flex items-center gap-2 flex-wrap shadow-sm">
      <div className="flex items-center gap-1.5 text-[10px] font-black uppercase tracking-widest text-slate-400 shrink-0">
        <Zap className="w-3 h-3 text-orange-400" /> Actions
      </div>
      <div className="h-4 w-px bg-slate-200 mx-0.5 shrink-0" />

      {/* Primary: upload actions */}
      <button
        type="button"
        onClick={() => onOpenUpload("photo")}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold bg-orange-600 border-orange-600 text-white hover:bg-orange-500 transition"
      >
        <Camera className="w-3.5 h-3.5" /> Upload Photos
      </button>

      <button
        type="button"
        onClick={() => onOpenUpload("signed_wcc")}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold bg-white border-emerald-300 text-emerald-700 hover:bg-emerald-50 transition"
      >
        <FileCheck2 className="w-3.5 h-3.5" /> Upload Signed WCC
      </button>

      {/* Divider between primary and secondary */}
      <div className="h-4 w-px bg-slate-200 mx-0.5 shrink-0" />

      {/* Secondary: management actions */}
      <div className="relative" data-wcc-picker>
        <button
          type="button"
          onClick={handleCreateWcc}
          disabled={stores.length === 0}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold bg-white border-slate-200 text-slate-700 hover:bg-slate-50 disabled:opacity-40 transition"
        >
          <FilePlus className="w-3.5 h-3.5 text-blue-500" /> Create WCC
        </button>
        {wccPickerOpen && stores.length > 1 && (
          <div className="absolute left-0 top-full mt-1 z-50 bg-white border border-slate-200 rounded-xl shadow-xl min-w-[200px] py-1">
            <p className="text-[10px] font-black uppercase tracking-wider text-slate-400 px-3 pt-2 pb-1">Select Store</p>
            {stores.map(s => (
              <button
                key={s.storeCode}
                type="button"
                onClick={() => {
                  setWccPickerOpen(false);
                  const existing = s.wccRecords[0] || s.dcRecords[0];
                  if (existing) onOpenWcc(existing);
                  else onGenerateWcc(s.storeCode, s.storeId ?? null);
                }}
                className="w-full text-left px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 flex items-center gap-2"
              >
                <MapPin className="w-3 h-3 text-orange-400 shrink-0" />
                <span className="flex-1 truncate">{s.storeName || s.storeCode}</span>
                <Chip label={s.storeCode} />
                {(s.wccRecords.length > 0 || s.dcRecords.length > 0) && <span className="ml-auto text-[10px] text-blue-600 font-black">Edit</span>}
              </button>
            ))}
          </div>
        )}
      </div>

      {isBoltMode ? (
        <button type="button" onClick={() => window.print()} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold bg-white border-slate-200 text-slate-700 hover:bg-slate-50 transition">
          <FileText className="w-3.5 h-3.5 text-slate-400" /> Print / PDF
        </button>
      ) : (
        <a href={`/api/operations/estimates/${estimate.id}/pdf`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold bg-white border-slate-200 text-slate-700 hover:bg-slate-50 transition">
          <FileText className="w-3.5 h-3.5 text-slate-400" /> View Estimate
        </a>
      )}

      <button
        type="button"
        onClick={onOpenInvoice}
        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold transition ${
          invoiceReadiness?.isInvoiceReady
            ? "bg-emerald-50 border-emerald-300 text-emerald-800 hover:bg-emerald-100 font-black shadow-xs"
            : "bg-white border-slate-200 text-slate-700 hover:bg-slate-50"
        }`}
      >
        <IndianRupee className={`w-3.5 h-3.5 ${invoiceReadiness?.isInvoiceReady ? "text-emerald-600" : "text-slate-400"}`} />
        {data?.invoices[0] ? "View Invoice" : "Create Invoice"}
      </button>
    </div>
  );
};

// ── Main Component ────────────────────────────────────────────────────────────

const ProjectWorkspace: React.FC<ProjectWorkspaceProps> = ({
  estimate,
  clients,
  brands,
  stores: masterStores,
  products,
  canonicalChallans = [],
  token,
  onBack,
  onOpenWcc,
  onPreviewWcc,
  onGenerateWcc,
  onPrintWcc,
  onOpenInvoice,
  onPoUpload,
  onRefresh,
  initialTab = "overview",
  externalRefreshKey = 0,
}) => {
  const [activeTab, setActiveTab] = React.useState<ProjectTab>(initialTab);
  const [data, setData] = React.useState<ProjectData | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [refreshKey, setRefreshKey] = React.useState(0);
  const [uploadModal, setUploadModal] = React.useState<UploadMode | null>(null);

  const authHeader = { Authorization: `Bearer ${token}` };

  const load = React.useCallback(async () => {
    if (!estimate?.id) return;
    setLoading(true);
    setError(null);
    try {
      if (isBoltMode) {
        // In Bolt mode the /api/projects/:id route doesn't exist — go straight to fallback.
        setData(await loadProjectDataFallback(estimate, masterStores, authHeader, token));
      } else {
        try {
          const payload = await fetchJson(`/api/projects/${estimate.id}`, { headers: authHeader });
          setData(normalizeProjectData(payload));
        } catch (err: any) {
          if (!String(err?.message || "").includes("instead of JSON")) throw err;
          setData(await loadProjectDataFallback(estimate, masterStores, authHeader, token));
        }
      }
    } catch (e: any) {
      setError(e?.message || "Failed to load project");
    } finally {
      setLoading(false);
    }
  }, [estimate?.id, token, refreshKey, externalRefreshKey, masterStores]);

  React.useEffect(() => { load(); }, [load]);

  // The parent owns canonical delivery_challans state. A successful dc-save
  // updates it once, and Project Workspace immediately rebuilds its derived
  // store rows without waiting for a second network refresh.
  React.useEffect(() => {
    if (!isBoltMode || !data || !estimate?.id) return;
    const challans = canonicalChallans.filter(challan => challan.estimateId === estimate.id);
    // The selected-project cache begins empty while its first project request
    // is in flight. Do not let that transient empty cache erase the canonical
    // rows just fetched by the workspace; successful WCC saves always supply
    // a concrete challan row and update immediately below.
    if (challans.length === 0) return;
    setData(prev => prev ? {
      ...prev,
      challans,
      stores: projectStoresFromCanonicalRecords(
        estimate,
        prev.items,
        masterStores,
        challans,
        prev.allExecutionDocuments || [],
        prev.executionOverlays || [],
      ),
    } : prev);
  }, [canonicalChallans, estimate, masterStores]);

  React.useEffect(() => {
    setActiveTab(initialTab);
  }, [estimate?.id, initialTab]);

  const refresh = () => {
    setRefreshKey(k => k + 1);
    onRefresh();
  };

  const [packetRequirements, setPacketRequirements] = React.useState<InvoicePacketRequirements>({
    ...DEFAULT_INVOICE_PACKET_REQUIREMENTS,
  });

  React.useEffect(() => {
    if (!estimate) return;
    const compId = estimate.companyId || 1;
    fetchInvoicePacketRequirements(token, compId)
      .then((allReqs) => {
        const targetBrandId = estimate.brandId;
        const targetBrand = (brands || []).find((b: any) => Number(b.id) === Number(targetBrandId));
        const resolved = resolveInvoicePacketRequirements(allReqs, {
          companyId: compId,
          brandId: targetBrandId,
          clientId: estimate.clientId,
          parentBrandName: targetBrand?.parentBrand,
          allBrands: brands,
        });
        setPacketRequirements(resolved.requirements);
      })
      .catch((err) => console.warn("Failed to load packet requirements in ProjectWorkspace:", err));
  }, [estimate?.id, estimate?.brandId, estimate?.clientId, token, brands]);

  const invoiceReadiness = React.useMemo(() => {
    if (!estimate || !data?.stores) return null;
    return evaluateInvoiceReadinessFromStoreRows(estimate, data.stores, packetRequirements);
  }, [estimate, data?.stores, packetRequirements]);

  // Derived Invoice + Transport display status. Purely computed from the
  // already-loaded execution documents — no persisted status changes.
  const transportCompliance = React.useMemo(() => {
    if (!estimate || !data) return null;
    const docs = data.allExecutionDocuments?.length
      ? data.allExecutionDocuments
      : data.projectDocuments || [];
    return evaluateTransportCompliance(
      estimate,
      data.items || [],
      docs,
      getEstimateScopedStores(estimate, data.items || [], masterStores, data.challans || []),
    );
  }, [estimate, data, masterStores]);

  const combinedReadiness = invoiceReadiness
    ? getCombinedReadinessDisplay(invoiceReadiness.isInvoiceReady, transportCompliance)
    : null;

  // Automatically sync estimate workflow status between PO RECEIVED and INVOICE READY
  React.useEffect(() => {
    if (!invoiceReadiness || !invoiceReadiness.hasPo || !estimate?.id) return;
    const currentStatus = estimate.status;
    if (invoiceReadiness.isInvoiceReady && currentStatus !== "invoice_ready") {
      (async () => {
        try {
          await updateEstimate(token, estimate.id, { status: "invoice_ready" });
          estimate.status = "invoice_ready";
          onRefresh();
        } catch (err) {
          console.error("Failed to auto-transition estimate to invoice_ready:", err);
        }
      })();
    } else if (!invoiceReadiness.isInvoiceReady && currentStatus === "invoice_ready") {
      (async () => {
        try {
          await updateEstimate(token, estimate.id, { status: "po_received" });
          estimate.status = "po_received";
          onRefresh();
        } catch (err) {
          console.error("Failed to revert estimate from invoice_ready to po_received:", err);
        }
      })();
    }
  }, [invoiceReadiness, estimate, token, onRefresh]);

  const client = clients.find(c => c.id === estimate.clientId);
  const brand = brands.find(b => b.id === estimate.brandId);

  const totalPhotos = data?.stores.reduce((s, r) => s + r.stats.photoCount, 0) ?? 0;
  const totalWcc = data?.stores.reduce((s, r) => s + r.stats.wccCount, 0) ?? 0;

  const tabs: { key: ProjectTab; label: string; count?: number }[] = [
    { key: "overview", label: "Overview" },
    { key: "photos", label: "Installation Photos", count: totalPhotos },
    { key: "wcc", label: "WCC", count: totalWcc },
    { key: "execution", label: "Execution", count: data?.stores.length },
    { key: "documents", label: "Documents", count: data ? data.projectDocuments.length : undefined },
    { key: "invoice", label: "Invoice", count: data?.invoices.length },
    { key: "activity", label: "Activity" },
  ];

  // Stores for the upload modal (simplified shape)
  const modalStores = (data?.stores ?? []).map(s => ({
    storeId: s.storeId,
    storeCode: s.storeCode,
    storeName: s.storeName,
  }));

  return (
    <div className="space-y-0">
      {/* Back + Header */}
      <div className="mb-4">
        <button type="button" onClick={onBack} className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-500 hover:text-slate-800 mb-3">
          <ArrowLeft className="w-3.5 h-3.5" /> Back to Projects
        </button>
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-mono font-black text-orange-700 text-lg">{estimate.estimateNumber}</span>
              {combinedReadiness && combinedReadiness.tone === "amber" ? (
                <span
                  className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-black bg-amber-50 text-amber-700 border border-amber-300 ring-1 ring-amber-600/20"
                  title={`Transport receipts pending for ${combinedReadiness.pendingCount} of ${combinedReadiness.totalRequired} outstation stores`}
                >
                  <Clock className="w-3.5 h-3.5 text-amber-600" />
                  INV READY · TP PENDING
                </span>
              ) : invoiceReadiness?.isInvoiceReady ? (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-black bg-emerald-50 text-emerald-700 border border-emerald-300 ring-1 ring-emerald-600/20">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                  INVOICE READY
                </span>
              ) : invoiceReadiness?.hasPo ? (
                <div className="inline-flex items-center gap-1.5 flex-wrap">
                  <StatusBadge status="po_received" />
                  <span className="text-xs font-semibold text-amber-700 bg-amber-50 px-2 py-0.5 rounded border border-amber-200">
                    Pending Completion ({invoiceReadiness.completedStores}/{invoiceReadiness.totalStores} stores ready)
                  </span>
                </div>
              ) : (
                <StatusBadge status={estimate.status} />
              )}
              {estimate.poNumber && (
                <span className="font-mono text-[11px] px-2 py-0.5 rounded border bg-purple-50 border-purple-200 text-purple-700">
                  PO {estimate.poNumber}
                </span>
              )}
            </div>
            <p className="text-sm text-slate-600 mt-0.5">
              {client?.name}{brand ? ` · ${brand.name}` : ""}{estimate.title ? ` · ${estimate.title}` : ""}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button type="button" onClick={refresh} className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border text-xs font-bold bg-white border-slate-200 text-slate-600 hover:bg-slate-50">
              <RefreshCw className="w-3.5 h-3.5" /> Refresh
            </button>
          </div>
        </div>
      </div>

      {/* Quick Action Bar */}
      <QuickActionBar
        estimate={estimate}
        data={data}
        invoiceReadiness={invoiceReadiness}
        onOpenUpload={mode => setUploadModal(mode)}
        onGenerateWcc={onGenerateWcc}
        onOpenWcc={onOpenWcc}
        onOpenInvoice={() => onOpenInvoice({ estimateId: estimate.id, invoiceId: data?.invoices[0]?.id ?? null })}
      />

      {/* Tab Strip */}
      <div className="flex items-center gap-1 border-b border-slate-200 mb-5 overflow-x-auto">
        {tabs.map(tab => (
          <button
            key={tab.key}
            type="button"
            onClick={() => setActiveTab(tab.key)}
            className={`px-4 py-2.5 text-xs font-bold whitespace-nowrap border-b-2 transition flex items-center gap-1.5 ${activeTab === tab.key
              ? "border-orange-500 text-orange-600"
              : "border-transparent text-slate-500 hover:text-slate-700 hover:border-slate-200"
            }`}
          >
            {tab.label}
            {tab.count !== undefined && (
              <span className={`px-1.5 py-0.5 rounded text-[10px] font-black ${activeTab === tab.key ? "bg-orange-100 text-orange-700" : "bg-slate-100 text-slate-500"}`}>
                {tab.count}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* Content */}
      {loading ? (
        <div className="py-12 text-center text-slate-400">
          <RefreshCw className="w-6 h-6 mx-auto mb-2 animate-spin opacity-50" />
          <p className="text-sm">Loading project…</p>
        </div>
      ) : error ? (
        <div className="bg-red-50 border border-red-200 rounded-xl p-6 text-center">
          <AlertCircle className="w-8 h-8 mx-auto text-red-400 mb-2" />
          <p className="text-sm font-bold text-red-700">{error}</p>
          <button type="button" onClick={refresh} className="mt-3 px-3 py-1.5 rounded border text-xs font-bold bg-white border-red-200 text-red-700 hover:bg-red-50">Retry</button>
        </div>
      ) : data ? (
        <>
          {activeTab === "overview" && (
            <OverviewTab
              data={data}
              clients={clients}
              brands={brands}
              invoiceReadiness={invoiceReadiness}
              packetRequirements={packetRequirements}
              onGoToTab={setActiveTab}
              onPoUpload={onPoUpload}
              onOpenInvoice={() => onOpenInvoice({ estimateId: estimate.id, invoiceId: data.invoices[0]?.id || null })}
            />
          )}
          {activeTab === "photos" && (
            <PhotosTab
              data={data}
              token={token}
              onOpenUpload={() => setUploadModal("photo")}
              onRefresh={refresh}
            />
          )}
          {activeTab === "wcc" && (
            <WccTab
              data={data}
              token={token}
              onOpenUpload={() => setUploadModal("signed_wcc")}
              onOpenWcc={onOpenWcc}
              onPreviewWcc={onPreviewWcc}
              onGenerateWcc={onGenerateWcc}
              onPrintWcc={onPrintWcc}
              onRefresh={refresh}
            />
          )}
          {activeTab === "execution" && (
            <ExecutionTab
              data={data}
              estimate={estimate}
              token={token}
              packetRequirements={packetRequirements}
              onOpenWcc={onOpenWcc}
              onPreviewWcc={onPreviewWcc}
              onGenerateWcc={onGenerateWcc}
              onPrintWcc={onPrintWcc}
              onRefresh={refresh}
            />
          )}
          {activeTab === "documents" && (
            <DocumentsTab
              data={data}
              token={token}
              clients={clients}
              stores={masterStores}
              products={products}
              onPoUpload={onPoUpload}
              onRefresh={refresh}
              onOpenWcc={onOpenWcc}
              onPreviewWcc={onPreviewWcc}
            />
          )}
          {activeTab === "invoice" && (
            <InvoiceTab
              data={data}
              token={token}
              onOpenInvoice={() => onOpenInvoice({ estimateId: estimate.id, invoiceId: data.invoices[0]?.id || null })}
              onRefresh={refresh}
            />
          )}
          {activeTab === "activity" && (
            <ActivityTab estimateId={estimate.id} token={token} />
          )}
        </>
      ) : null}

      {/* Upload Modal */}
      {uploadModal && (
        <ProjectUploadModal
          mode={uploadModal}
          estimateId={estimate.id}
          stores={modalStores}
          token={token}
          companyId={estimate.companyId || (estimate as any).company_id}
          onClose={() => setUploadModal(null)}
          onSuccess={refresh}
        />
      )}
    </div>
  );
};

export default ProjectWorkspace;
