import React, { useEffect, useMemo, useState } from "react";
import { formatCurrency } from "@/utils/format";
import { useAuth } from "../contexts/AuthContext";
import { isAblblFormat, extractInvoiceSequence, extractPoNumber, getPacketPdfFilename, getPacketPdfTitle } from "../../../shared/textFormat";
import { Package, Search, Printer, Loader as Loader2, FileDown, TriangleAlert as AlertTriangle, SlidersHorizontal, Copy, Check, Mail, RotateCw, Truck, Upload, FileText, CheckCircle2, X } from "lucide-react";
import { PDFDocument, rgb } from "pdf-lib";
import html2canvas from "html2canvas";
import EstimateDocument from "../components/EstimateDocument";
import InvoiceDocument from "../components/InvoiceDocument";
import InvoiceSummaryDocument, { copyInvoiceSummaryToClipboard } from "../components/InvoiceSummaryDocument";
import type { Client, Product, Store } from "./operations/types";
import { isBoltMode } from "../lib/supabase";
import { fetchInvoices, fetchCompanySettings, fetchEstimateById, fetchEstimateItems, fetchDeliveryChallansForEstimate, fetchPaymentsForInvoice, fetchClients, fetchStores, fetchProducts, fetchExecutionDocuments, fetchExecutionStores, getExecutionDocumentSignedUrl, openExecutionDocument, fetchInvoiceById, registerExecutionDocument, uploadToStorage, updateExecutionDocumentMetadata, fetchInvoicePacketRequirements, fetchBrands, isWccDeliveryChallan, submitEstimate } from "../lib/api";
import { evaluateTransportCompliance, isVerifiedTransportInvoice, type TransportComplianceSummary } from "../../../shared/transportCompliance";
import type { ScopedStore } from "@shared/storeScoping";
import {
  InvoicePacketRequirements,
  DEFAULT_INVOICE_PACKET_REQUIREMENTS,
  resolveInvoicePacketRequirements,
  RequirementSource,
} from "../../../shared/packetRequirements";

interface Invoice {
  id: number;
  invoiceNumber: string;
  partyName: string;
  totalAmount: number;
  paidAmount?: number;
  date: string;
  dueDate: string;
  status: string;
  estimateId?: number | null;
  clientId?: number | null;
  remarks?: string | null;
  amount?: number;
  taxAmount?: number;
  lineItems?: any[];
  poNumber?: string | null;
  storeId?: number | null;
  storeCode?: string | null;
  storeName?: string | null;
  companyId?: number | null;
}

interface PacketData {
  invoice: Invoice;
  estimate: any;
  estimateItems: any[];
  challans: any[];
  client: any;
  payments: any[];
  stores?: Store[];
  clients?: Client[];
  products?: Product[];
  executionDocuments?: any[];
  executionStores?: any[];
}

interface PacketPage {
  id: string;
  label: string;
  kind: "summary" | "invoice" | "po" | "estimate" | "project" | "photo" | "wcc" | "store-file";
  filePath?: string | null;
  storagePath?: string | null;
  mimeType?: string | null;
  storeCode?: string | null;
  sapCode?: string | null;
  storeName?: string | null;
  caption?: string | null;
  included: boolean;
}

// 194 mm is the printable width of the normal Estimate A4 flow: A4 less its
// standard 8 mm print margins, expressed at the browser's 96 CSS dpi.
const STANDARD_PRINTABLE_CSS_WIDTH = 733;

const fitText = (value: unknown, max = 80) => {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const estimatePrintMode = () => {
  try {
    const saved = JSON.parse(window.localStorage.getItem("sunrise_estimate_print_options") || "{}");
    return saved?.mode === "normal" ? "normal" : "compact";
  } catch {
    return "compact";
  }
};

const SafeImage: React.FC<React.ImgHTMLAttributes<HTMLImageElement> & { fallback?: string }> = ({ fallback = "Image unavailable", ...props }) => {
  const [failed, setFailed] = useState(!props.src);
  if (failed) return <div className="flex items-center justify-center border border-dashed border-slate-300 bg-slate-50 text-slate-500 text-xs rounded p-6">{fallback}</div>;
  return <img {...props} onError={(event) => { props.onError?.(event); setFailed(true); }} />;
};

import {
  getEstimateScopedStores,
  getInvoiceScopedStores,
  isStoreWiseInvoice,
} from "@shared/storeScoping";
import { orderedStoreKeysFromGrouping } from "./operations/utils/estimateOrdering";

const docTypeLabel = (type: string) => ({
  photo: "Installation Photo", installation_photo: "Installation Photo", execution_photo: "Completion Photo",
  completion_photo: "Completion Photo", additional_photo: "Additional Photo",
  signed_wcc: "Signed WCC", signed_dc: "Signed Delivery Challan", transport_receipt: "Transport Receipt",
  lr_copy: "LR Copy", courier_receipt: "Courier Receipt", gate_pass: "Gate Pass", eway_bill: "E-Way Bill",
  extra: "Other Project Document", field_upload: "Project Document", client_po: "Purchase Order", po: "Purchase Order",
} as Record<string, string>)[type] || type.replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase());

const storeCodeFor = (value: any) => String(value?.storeCode || value?.metadata?.storeCode || "").trim();
const isPhotoType = (type: string) => ["photo", "installation_photo", "execution_photo", "completion_photo", "additional_photo"].includes(type);
const isSignedType = (type: string) => ["signed_wcc", "signed_dc"].includes(type);
const isPoType = (type: string) => ["po", "client_po"].includes(type);
// wcc_photo is the photo uploaded in WCC builder / draft WCC — not wanted in the client packet.
// The client packet only includes the signed WCC that was stamped and uploaded, plus true installation photos.
const isExcludedType = (type: string) => ["wcc", "wcc_photo"].includes(type);
const isExcludedDoc = (doc: any) =>
  isExcludedType(doc?.documentType) ||
  doc?.metadata?.source === "delivery_challans.metadata.photos" ||
  doc?.metadata?.source === "delivery_challans.photoPath";
const isStoreScopeDoc = (doc: any) => Boolean(storeCodeFor(doc) || doc?.deliveryChallanId);

async function signPacketDocument(doc: any, estimateId: number): Promise<PacketPage | null> {
  const storagePath = String(doc.storagePath || doc.filePath || "");
  if (!storagePath) return null;
  const isPo = doc.kind === "po" || doc.documentType === "po" || doc.documentType === "client_po";
  const docId = typeof doc.id === "number" ? doc.id : (typeof doc.id === "string" && !isNaN(Number(doc.id)) ? Number(doc.id) : undefined);
  try {
    const filePath = await getExecutionDocumentSignedUrl(storagePath, false, estimateId, isPo, docId);
    return { ...doc, filePath, storagePath } as PacketPage;
  } catch (error) {
    console.warn("[invoice-packet] document unavailable", storagePath, error);
    return { ...doc, filePath: null, storagePath } as PacketPage;
  }
}


const InvoicePacketPage: React.FC = () => {
  const { token } = useAuth();
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [packet, setPacket] = useState<PacketData | null>(null);
  const [pages, setPages] = useState<PacketPage[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [sellerProfile, setSellerProfile] = useState<any>({});
  const [fromUrl, setFromUrl] = useState(false);
  const [pdfMode, setPdfMode] = useState<string | null>(null);
  const [generatedPacketPdf, setGeneratedPacketPdf] = useState<Blob | null>(null);
  const [copyStatus, setCopyStatus] = useState<string>("");
  const [packetError, setPacketError] = useState<string | null>(null);
  const [packetLoading, setPacketLoading] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [generationError, setGenerationError] = useState<string | null>(null);
  const [generationNotice, setGenerationNotice] = useState<string | null>(null);
  const [transportCompliance, setTransportCompliance] = useState<TransportComplianceSummary | null>(null);
  const [uploadingTransportStoreCode, setUploadingTransportStoreCode] = useState<string | null>(null);
  const [uploadTargetStore, setUploadTargetStore] = useState<ScopedStore | null>(null);
  const transportInputRef = React.useRef<HTMLInputElement>(null);
  const buildingRef = React.useRef(false);
  const [viewerModal, setViewerModal] = useState<{
    url: string;
    blob: Blob;
    filename: string;
    title: string;
    scope: "all" | "invoice";
  } | null>(null);

  useEffect(() => {
    if (!viewerModal) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (viewerModal?.url) {
          const u = viewerModal.url;
          window.setTimeout(() => URL.revokeObjectURL(u), 1000);
        }
        setViewerModal(null);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [viewerModal]);

  const [submitStatus, setSubmitStatus] = useState<string>("");
  const [submittingEstimate, setSubmittingEstimate] = useState(false);

  // Reuses the exact same submission flow as the Estimate Summary's purple
  // "Submitted" button (EstimatePreview.handleMarkEstimateSubmitted →
  // api.submitEstimate). Marks the LINKED ESTIMATE archived/submitted — the
  // invoice record itself is not changed here.
  const handleMarkEstimateSubmitted = async () => {
    const est = packet?.estimate;
    if (!est || submittingEstimate) return;
    const currentStatus = String(est.status || "").toLowerCase();
    if (currentStatus === "archived" || currentStatus === "submitted") return;
    if (!confirm("Have you downloaded and emailed this invoice packet to the customer?")) return;
    setSubmittingEstimate(true);
    setSubmitStatus("");
    try {
      await submitEstimate(token, est.id);
      setPacket(prev => prev?.estimate ? { ...prev, estimate: { ...prev.estimate, status: "archived" } } : prev);
      setSubmitStatus("Submitted ✓");
      window.setTimeout(() => setSubmitStatus(""), 4000);
      // Re-fetch the invoice list so the Estimate Register / Invoice lists
      // reflect the new status without a manual page reload.
      fetchInvoices(token).then(invs => setInvoices(invs as Invoice[])).catch(() => {});
    } catch (err: any) {
      alert(err?.message || "Failed to mark estimate as submitted");
    } finally {
      setSubmittingEstimate(false);
    }
  };

  const handleCopySummary = async () => {
    if (!packet) return;
    const ok = await copyInvoiceSummaryToClipboard(packet, sellerProfile, pages);
    if (ok) {
      setCopyStatus("Copied ✓");
      window.setTimeout(() => setCopyStatus(""), 2500);
    } else {
      setCopyStatus("Copy failed");
      window.setTimeout(() => setCopyStatus(""), 2500);
    }
  };

  const [targetFitPages, setTargetFitPages] = useState<number | null>(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem("sunrise_packet_print_options") || "{}");
      return saved?.fitPages !== undefined ? saved.fitPages : null;
    } catch {
      return null;
    }
  });

  const [printScale, setPrintScale] = useState<number>(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem("sunrise_packet_print_options") || "{}");
      return saved?.scale || 100;
    } catch {
      return 100;
    }
  });

  const [printMode, setPrintMode] = useState<"normal" | "compact">(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem("sunrise_packet_print_options") || "{}");
      return saved?.mode || "normal";
    } catch {
      return "normal";
    }
  });

  const [packetRequirements, setPacketRequirements] = useState<InvoicePacketRequirements>({
    ...DEFAULT_INVOICE_PACKET_REQUIREMENTS,
  });
  const [reqSource, setReqSource] = useState<RequirementSource>("default");

  const applyPacketPrintStyles = (scalePct: number, mode: "normal" | "compact") => {
    const scaleRatio = scalePct / 100;
    document.documentElement.style.setProperty("--packet-print-zoom", String(scaleRatio));
    let styleEl = document.getElementById("packet-dynamic-print-style") as HTMLStyleElement | null;
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = "packet-dynamic-print-style";
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = `
      @media print {
        @page {
          size: A4 portrait;
          margin: 6mm !important;
        }
        .invoice-print, .estimate-print, .summary-print {
          zoom: ${scaleRatio} !important;
          width: 100% !important;
        }
        .invoice-table td, .estimate-table td {
          padding: ${mode === "compact" ? "4.5px 5.5px" : "5.5px 7px"} !important;
          vertical-align: middle !important;
          line-height: 1.35 !important;
        }
      }
    `;
  };

  useEffect(() => {
    applyPacketPrintStyles(printScale, printMode);
  }, [printScale, printMode]);

  const handleUpdatePrintScale = (scalePct: number, clearFit = true) => {
    setPrintScale(scalePct);
    if (clearFit) {
      setTargetFitPages(null);
    }
    try {
      const saved = JSON.parse(window.localStorage.getItem("sunrise_packet_print_options") || "{}");
      window.localStorage.setItem("sunrise_packet_print_options", JSON.stringify({ ...saved, scale: scalePct, ...(clearFit ? { fitPages: null } : {}) }));
    } catch { /* ignore */ }
  };

  const handleUpdatePrintMode = (mode: "normal" | "compact") => {
    setPrintMode(mode);
    try {
      const saved = JSON.parse(window.localStorage.getItem("sunrise_packet_print_options") || "{}");
      window.localStorage.setItem("sunrise_packet_print_options", JSON.stringify({ ...saved, mode }));
    } catch { /* ignore */ }
  };

  const handleFitToPages = (targetPages: number) => {
    setTargetFitPages(targetPages);
    try {
      const saved = JSON.parse(window.localStorage.getItem("sunrise_packet_print_options") || "{}");
      window.localStorage.setItem("sunrise_packet_print_options", JSON.stringify({ ...saved, fitPages: targetPages }));
    } catch { /* ignore */ }
    const totalItems = (packet?.estimateItems?.length || 0) + (packet?.invoice?.lineItems?.length || 0);
    if (targetPages === 1) {
      handleUpdatePrintScale(totalItems > 15 ? 70 : 85, false);
      handleUpdatePrintMode("compact");
    } else if (targetPages === 2) {
      handleUpdatePrintScale(totalItems > 45 ? 75 : 85, false);
      handleUpdatePrintMode("compact");
    } else {
      handleUpdatePrintScale(totalItems > 60 ? 75 : 85, false);
      handleUpdatePrintMode("compact");
    }
  };

  useEffect(() => {
    const u = new URLSearchParams(window.location.search);
    const id = u.get("id");
    if (id) {
      setSelectedId(parseInt(id, 10));
      setFromUrl(true);
    }
    const mode = u.get("pdfMode");
    if (mode) setPdfMode(mode);
  }, []);

  useEffect(() => {
    const load = async () => {
      try {
        const [settings, invs] = await Promise.all([
          fetchCompanySettings(token),
          fetchInvoices(token)
        ]);
        if (settings) setSellerProfile(settings);
        setInvoices(invs as Invoice[]);
      } catch (err) {
        console.error(err);
      } finally {
        setLoading(false);
      }
    };
    load();
  }, [token]);

  useEffect(() => {
    if (!selectedId) {
      setPacket(null); setPages([]); setGeneratedPacketPdf(null);
      setPacketError(null);
      return;
    }
    setPacketLoading(true);
    setPacketError(null);
    const load = async () => {
      try {
        let data: PacketData | null = null;
        if (isBoltMode) {
          // Client-side packet assembly from Supabase
          // Wait for invoices to load before deciding the invoice is missing
          let inv = invoices.find((i: any) => i.id === selectedId);
          if (!inv && loading) {
            setPacketLoading(false);
            return; // will re-run when invoices arrive
          }
          if (!inv) {
            // Fetch directly by ID in case activeCompanyId in storage doesn't match
            inv = await fetchInvoiceById(token, selectedId);
          }
          if (!inv) {
            setPacketError(`Invoice #${selectedId} was not found. It may have been deleted or you may not have access to it.`);
            setPacketLoading(false);
            return;
          }
          const estimateId = inv.estimateId ?? null;
          const [estimate, estimateItems, challans, payments, clients, stores, products, executionDocuments, executionStores] = await Promise.all([
            estimateId ? fetchEstimateById(token, estimateId) : Promise.resolve(null),
            estimateId ? fetchEstimateItems(token, estimateId) : Promise.resolve([]),
            estimateId ? fetchDeliveryChallansForEstimate(token, estimateId) : Promise.resolve([]),
            fetchPaymentsForInvoice(token, selectedId),
            fetchClients(token),
            fetchStores(token),
            fetchProducts(token),
            estimateId ? fetchExecutionDocuments(token, estimateId) : Promise.resolve([]),
            estimateId ? fetchExecutionStores(token, estimateId) : Promise.resolve([]),
          ]);
          const client = clients.find((c: any) => c.id === inv.clientId);
          data = { invoice: inv, estimate, estimateItems, challans, client, payments, stores, clients, products, executionDocuments, executionStores };
        } else {
          const res = await fetch(`/api/finance/invoice-packet/${selectedId}`, { headers: { Authorization: `Bearer ${token}` } });
          if (res.ok) {
            data = await res.json();
          } else {
            const errJson = await res.json().catch(() => ({}));
            throw new Error(errJson.message || `Failed to load invoice packet (HTTP ${res.status})`);
          }
        }
        if (data) {
          const invCompanyId = data.invoice?.companyId || (data.estimate?.companyId ?? 1);
          if (invCompanyId && (!sellerProfile?.companyId || sellerProfile.companyId !== invCompanyId)) {
            const compSettings = await fetchCompanySettings(token, invCompanyId).catch(() => null);
            if (compSettings) setSellerProfile(compSettings);
          }
          // A generated PDF is the immutable source used by both Download and
          // Print. Invalidate it whenever a different packet is assembled.
          setGeneratedPacketPdf(null);
          setPacket(data);
          const estimateId = Number(data.estimate?.id || 0);
          const docs = (data.executionDocuments || []).filter((d: any) => d.status !== "deleted" && d.status !== "replaced");
          type PacketEntry = { type: "static"; page: PacketPage } | { type: "file"; page: Omit<PacketPage, "included"> };
          const entries: PacketEntry[] = [];
          const seen = new Set<string>();
          const byUploadTime = (a: any, b: any) => new Date(a.uploadedAt || a.createdAt || 0).getTime() - new Date(b.uploadedAt || b.createdAt || 0).getTime();

          const queueFile = (page: Omit<PacketPage, "included">) => {
            const raw = String(page.storagePath || page.filePath || "");
            if (!raw || seen.has(raw)) return;
            seen.add(raw);
            entries.push({ type: "file", page });
          };

          // Invoice Summary is an email copy utility only — NOT a packet page.
          // Packet starts directly with Client Billing Invoice.
          entries.push({ type: "static", page: { id: "inv", label: "Client Billing Invoice", kind: "invoice", included: true } });

          // Prefer the Estimate's PO reference, then fall back to the active PO
          // upload row used by the existing documents workflow.
          const poUpload = docs.filter((doc: any) => isPoType(doc.documentType)).sort(byUploadTime)[0];
          const poStoragePath = data.estimate?.poFilePath || poUpload?.storagePath || poUpload?.filePath;
          if (poStoragePath) {
            queueFile({ id: "po", label: `Purchase Order (${data.estimate?.poNumber || "PO"})`, kind: "po", storagePath: poStoragePath, mimeType: poUpload?.mimeType });
          }

          if (data.estimate) {
            entries.push({ type: "static", page: { id: "est", label: `Estimate ${data.estimate.estimateNumber}`, kind: "estimate", included: true } });
          }

          // Universal store scoping:
          // 1. Resolve stores belonging strictly to this estimate (store_grouping, items, store_id)
          // 2. Scope to invoice: if store-wise invoice, narrow strictly to that 1 store; if complete, include all estimate stores
          const estimateScopedStores = getEstimateScopedStores(
            data.estimate,
            data.estimateItems || [],
            data.stores || [],
            data.challans || []
          );
          const activeScopedStores = getInvoiceScopedStores(
            estimateScopedStores,
            data.invoice,
            data.stores || []
          );
          const comp = evaluateTransportCompliance(
            data.estimate,
            data.estimateItems || [],
            data.executionDocuments || [],
            activeScopedStores,
            data.client || data.invoice
          );
          setTransportCompliance(comp);

          // Load and resolve Brand-wise invoice packet requirements
          const [allReqs, allBrandsList] = await Promise.all([
            fetchInvoicePacketRequirements(token, invCompanyId).catch(() => []),
            fetchBrands(token).catch(() => []),
          ]);
          const targetBrandId = data.estimate?.brandId || (activeScopedStores[0]?.storeId ? (data.stores || []).find((s: any) => s.id === activeScopedStores[0].storeId)?.brandId : null);
          const targetBrand = (allBrandsList || []).find((b: any) => Number(b.id) === Number(targetBrandId));
          const resolvedReqs = resolveInvoicePacketRequirements(allReqs, {
            companyId: invCompanyId,
            brandId: targetBrandId,
            clientId: data.invoice?.clientId || data.estimate?.clientId,
            parentBrandName: targetBrand?.parentBrand,
            allBrands: allBrandsList,
          });
          setPacketRequirements(resolvedReqs.requirements);
          setReqSource(resolvedReqs.source);
          const isStoreScoped = isStoreWiseInvoice(data.invoice);
          const scopedStoreCodes = new Set(activeScopedStores.map(s => s.storeCode.toLowerCase()).filter(Boolean));
          const scopedStoreIds = new Set(activeScopedStores.map(s => s.storeId).filter((id): id is number => id != null));

          const isChallanInScope = (dc: any): boolean => {
            const dcCode = storeCodeFor(dc).toLowerCase();
            const dcSid = dc.storeId || dc.metadata?.storeId ? Number(dc.storeId || dc.metadata?.storeId) : null;
            if (dcCode && scopedStoreCodes.has(dcCode)) return true;
            if (dcSid && scopedStoreIds.has(dcSid)) return true;
            if (!isStoreScoped && activeScopedStores.length === 0) return true;
            return false;
          };

          const scopedChallans = [...(data.challans || [])].filter(isChallanInScope);
          const scopedChallanIds = new Set(scopedChallans.map((dc: any) => Number(dc.id)));

          // Transport / project uploads:
          // For store-wise invoice: only store-scoped transport docs are included with that store
          // For complete invoice: general project docs (no store code, no DC id) are included here
          const projectDocs = isStoreScoped
            ? []
            : docs
                .filter((doc: any) => !isPoType(doc.documentType) && !isExcludedDoc(doc) && !isSignedType(doc.documentType) && !isPhotoType(doc.documentType) && !isStoreScopeDoc(doc))
                .sort(byUploadTime);
          const legacyProjectDocs = scopedChallans.flatMap((dc: any) => [
            dc.transportReceiptPath && { id: `legacy-transport-${dc.id}`, documentType: "transport_receipt", storagePath: dc.transportReceiptPath, createdAt: dc.createdAt },
            dc.extraDocPath && { id: `legacy-extra-${dc.id}`, documentType: "extra", storagePath: dc.extraDocPath, createdAt: dc.createdAt },
          ]).filter(Boolean).sort(byUploadTime) as any[];

          for (const doc of [...projectDocs, ...legacyProjectDocs].sort(byUploadTime)) {
            queueFile({
              id: `project-${doc.id}`,
              label: docTypeLabel(doc.documentType),
              kind: "project",
              storagePath: doc.storagePath || doc.filePath,
              mimeType: doc.mimeType,
              caption: doc.caption || doc.description || doc.notes || null,
            });
          }

          // Build storeContexts strictly from activeScopedStores (never from global or phantom stores)
          const storeContexts: { storeCode: string; sapCode?: string; storeName: string; storeId: number | null; challans: any[] }[] = activeScopedStores.map(store => {
            const matchingChallans = scopedChallans.filter(dc => {
              const dcCode = storeCodeFor(dc).toLowerCase();
              const dcSid = dc.storeId || dc.metadata?.storeId ? Number(dc.storeId || dc.metadata?.storeId) : null;
              if (store.storeCode && dcCode && store.storeCode.toLowerCase() === dcCode) return true;
              if (store.storeId && dcSid && store.storeId === dcSid) return true;
              return false;
            });
            return {
              storeCode: store.storeCode,
              sapCode: store.sapCode,
              storeName: store.storeName,
              storeId: store.storeId,
              challans: matchingChallans,
            };
          });

          // Fallback for general estimates with no stores
          if (activeScopedStores.length === 0 && (scopedChallans.length > 0 || docs.some(d => isSignedType(d.documentType) || isPhotoType(d.documentType)))) {
            storeContexts.push({
              storeCode: "",
              storeName: "Project",
              storeId: null,
              challans: scopedChallans,
            });
          }

          for (const context of storeContexts) {
            const storeCode = context.storeCode;
            const storeId = context.storeId;
            const store = (data.stores || []).find((s: any) =>
              (storeId && s.id === storeId) ||
              (storeCode && String(s.code || s.storeCode || "").trim().toLowerCase() === storeCode.toLowerCase())
            );
            const storeLabel = context.storeName || store?.name || (storeCode ? `Store ${storeCode}` : "Project");
            const challanIds = new Set(context.challans.map(dc => Number(dc.id)));
            const owned = docs.filter((d: any) => {
              if (isPoType(d.documentType) || isExcludedDoc(d)) return false;
              if (d.deliveryChallanId && challanIds.has(Number(d.deliveryChallanId))) return true;
              const dCode = storeCodeFor(d);
              if (storeCode && dCode) return dCode.toLowerCase() === storeCode.toLowerCase();
              if (!storeCode && !d.deliveryChallanId && !dCode) return true;
              return false;
            });
            const legacy = context.challans.flatMap((dc: any) => [
              dc.signedChallanPath && { id: `legacy-signed-${dc.id}`, documentType: isAblblFormat(dc.clientFormat) ? "signed_wcc" : "signed_dc", storagePath: dc.signedChallanPath },
            ]).filter(Boolean) as any[];

            // Per store: signed WCC, photos, then any other store attachment.
            const ordered = [...owned, ...legacy].sort((a: any, b: any) => {
              const rank = (d: any) => isSignedType(d.documentType) ? 0
                : ["photo", "installation_photo"].includes(d.documentType) ? 1
                : ["execution_photo", "completion_photo"].includes(d.documentType) ? 2
                : d.documentType === "additional_photo" ? 3
                : isPhotoType(d.documentType) ? 4 : 5;
              return rank(a) - rank(b) || new Date(a.uploadedAt || a.createdAt).getTime() - new Date(b.uploadedAt || b.createdAt).getTime();
            });

            for (const doc of ordered) {
              queueFile({
                id: `exec-${doc.id}`,
                label: isPhotoType(doc.documentType)
                  ? `${context.storeName || store?.name || "Store"} | ${storeCode || "—"}${context.sapCode || store?.sapCode ? ` | ${context.sapCode || store?.sapCode}` : ""}`
                  : `${storeLabel} — ${docTypeLabel(doc.documentType)}`,
                kind: isPhotoType(doc.documentType) ? "photo" : isSignedType(doc.documentType) ? "wcc" : "store-file",
                storagePath: doc.storagePath || doc.filePath,
                mimeType: doc.mimeType,
                storeCode,
                sapCode: context.sapCode || store?.sapCode || null,
                storeName: context.storeName || store?.name || storeLabel,
                caption: doc.caption || doc.description || doc.notes || null,
              });
            }
          }

          const resolvedPages = await Promise.all(
            entries.map(async (entry) => {
              if (entry.type === "static") return entry.page;
              return signPacketDocument({ ...entry.page, included: true }, estimateId);
            })
          );
          setPages(resolvedPages.filter(Boolean) as PacketPage[]);
        }
      } catch (err: any) {
        console.error("[invoice-packet] load error:", err);
        setPacketError(err?.message || "Failed to load the invoice packet. Please try again.");
      } finally {
        setPacketLoading(false);
      }
    };
    load();
  }, [selectedId, token, invoices, loading, retryNonce]);

  // Retained for the existing legacy deployment path. Bolt packet generation
  // remains entirely client-side and does not call this route mode.
  useEffect(() => {
    if (!pdfMode || !packet) return;
    // For invoice mode, wait for the InvoiceDocument to signal that logo and
    // signature images have been converted to base64 data URLs. For estimate
    // mode, use the original fixed delay.
    if (pdfMode === "invoice") {
      const checkReady = () => {
        if (document.documentElement.getAttribute("data-invoice-images-ready") === "true") {
          document.documentElement.setAttribute("data-pdf-ready", "true");
        } else {
          window.setTimeout(checkReady, 200);
        }
      };
      const timer = window.setTimeout(checkReady, 300);
      return () => window.clearTimeout(timer);
    }
    const timer = window.setTimeout(() => document.documentElement.setAttribute("data-pdf-ready", "true"), 1200);
    return () => window.clearTimeout(timer);
  }, [pdfMode, packet, sellerProfile]);

  const filtered = useMemo(() => {
    if (!search.trim()) return invoices;
    const q = search.toLowerCase();
    return invoices.filter(i => i.invoiceNumber.toLowerCase().includes(q) || i.partyName.toLowerCase().includes(q));
  }, [invoices, search]);

  const [building, setBuilding] = useState(false);
  const [missingDocs, setMissingDocs] = useState<{ store: string; missing: string[] }[] | null>(null);

  const computeMissing = (): { store: string; missing: string[] }[] => {
    const gaps: { store: string; missing: string[] }[] = [];
    const coreMissing: string[] = [];
    if (packetRequirements.taxInvoice && !packet?.invoice) coreMissing.push("Invoice");
    if (packetRequirements.purchaseOrder && !pages.some(p => p.kind === "po" && p.filePath)) coreMissing.push("Purchase Order");
    if (packetRequirements.estimate && !pages.some(p => p.kind === "estimate")) coreMissing.push("Estimate");
    if (coreMissing.length) gaps.push({ store: "Project-level", missing: coreMissing });

    if (!packet?.estimate) return gaps;

    // Use canonical estimate and invoice store scoping (never global/orphan execution stores)
    const estStores = getEstimateScopedStores(
      packet.estimate,
      packet.estimateItems || [],
      packet.stores || [],
      packet.challans || []
    );
    const activeStores = getInvoiceScopedStores(
      estStores,
      packet.invoice,
      packet.stores || []
    );

    for (const store of activeStores) {
      const sc = store.storeCode;
      const scLower = sc.toLowerCase();
      const storeLabel = store.storeName || (sc ? `Store ${sc}` : "Store");
      const storeMissing: string[] = [];

      const hasSignedWcc = pages.some(p =>
        p.kind === "wcc" &&
        p.filePath &&
        (scLower ? String(p.storeCode || "").trim().toLowerCase() === scLower : true)
      );
      const hasGeneratedWcc = (packet.challans || []).some((dc: any) =>
        isWccDeliveryChallan(dc) &&
        (scLower ? String(dc.storeCode || "").trim().toLowerCase() === scLower : true)
      );

      if (packetRequirements.signedWcc && !hasSignedWcc) storeMissing.push("Signed WCC");
      if (packetRequirements.generatedWcc && !hasGeneratedWcc) storeMissing.push("Generated WCC");

      const hasPhoto = pages.some(p =>
        p.kind === "photo" &&
        p.filePath &&
        (scLower ? String(p.storeCode || "").trim().toLowerCase() === scLower : true)
      );
      if (packetRequirements.installationPhotos && !hasPhoto) storeMissing.push("Installation Photos");

      // Check transport receipt for this store if outstation transport is required
      if (packetRequirements.transportReceipt) {
        const transReq = transportCompliance?.requirements?.find(r => {
          if (r.storeCode && scLower && r.storeCode.toLowerCase() === scLower) return true;
          if (r.storeId && store.storeId && r.storeId === store.storeId) return true;
          return false;
        });
        if (transReq && transReq.transportMode === "outstation" && transReq.status === "Pending") {
          const transDetails = [
            transReq.origin && transReq.destination ? `${transReq.origin} → ${transReq.destination}` : transReq.destination ? `Destination: ${transReq.destination}` : null,
            transReq.distanceKm ? `${transReq.distanceKm} KM` : null,
            transReq.transportAmount ? `₹${transReq.transportAmount.toLocaleString("en-IN")}` : null,
          ].filter(Boolean).join(" · ");
          storeMissing.push(`Transport Receipt not attached${transDetails ? ` (${transDetails})` : ""}`);
        }
      }

      if (packetRequirements.otherDocs) {
        const hasOther = pages.some(p => (p.kind === "project" || p.kind === "store-file") && p.filePath);
        if (!hasOther) storeMissing.push("Other Documents");
      }

      if (storeMissing.length) {
        gaps.push({ store: storeLabel, missing: storeMissing });
      }
    }
    return gaps;
  };

async function compressImageForPdf(buf: Uint8Array, mimeType: string, maxDimension = 1600, quality = 0.82): Promise<{ bytes: Uint8Array; isJpg: boolean }> {
  try {
    const blob = new Blob([buf], { type: mimeType });
    const imgUrl = URL.createObjectURL(blob);
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = reject;
      img.src = imgUrl;
    });

    let { width, height } = img;
    if (width > maxDimension || height > maxDimension) {
      if (width > height) {
        height = Math.round((height * maxDimension) / width);
        width = maxDimension;
      } else {
        width = Math.round((width * maxDimension) / height);
        height = maxDimension;
      }
    }

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      URL.revokeObjectURL(imgUrl);
      return { bytes: buf, isJpg: !mimeType.includes("png") };
    }
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    URL.revokeObjectURL(imgUrl);

    const dataUrl = canvas.toDataURL("image/jpeg", quality);
    const binary = atob(dataUrl.split(",")[1]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return { bytes, isJpg: true };
  } catch (err) {
    console.warn("Image compression fallback:", err);
    return { bytes: buf, isJpg: !mimeType.includes("png") };
  }
}

const dataUrlToBytes = (dataUrl: string): Uint8Array => {
  const binary = atob(dataUrl.split(",")[1]);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

  const buildInvoicePacketPdf = async (scope: "all" | "invoice" = "all"): Promise<Blob> => {
    if (!packet) throw new Error("No invoice packet is loaded");
    const pdf = await PDFDocument.create();
    const A4_W = 595.28;
    const A4_H = 841.89;
    const MARGIN = 42;
    const PRINT_MARGIN = 20; // Exact A4 margins
    const PRINTABLE_W = A4_W - PRINT_MARGIN * 2;
    const PRINTABLE_H = A4_H - PRINT_MARGIN * 2;
    const PRINTABLE_CSS_W = STANDARD_PRINTABLE_CSS_WIDTH;

    // Invoice summary is strictly email-only; never include in packet PDF
    const targetPages = scope === "invoice"
      ? pages.filter(p => p.kind === "invoice")
      : pages.filter(p => p.included && p.kind !== "summary");

    const addUnavailablePage = (label: string) => {
      const page = pdf.addPage([A4_W, A4_H]);
      page.drawRectangle({ x: MARGIN, y: 300, width: A4_W - MARGIN * 2, height: 180, color: rgb(0.97, 0.98, 0.99), borderColor: rgb(0.8, 0.84, 0.88), borderWidth: 1 });
      page.drawText("DOCUMENT UNAVAILABLE", { x: MARGIN + 24, y: 405, size: 17, color: rgb(0.15, 0.2, 0.28) });
      page.drawText(fitText(label, 70), { x: MARGIN + 24, y: 375, size: 10, color: rgb(0.4, 0.45, 0.52) });
      page.drawText("The packet was generated without this missing attachment.", { x: MARGIN + 24, y: 345, size: 9, color: rgb(0.4, 0.45, 0.52) });
    };

    for (const p of targetPages) {
      try {
        if (p.storagePath) {
          if (!p.filePath) { addUnavailablePage(p.label); continue; }
          const res = await fetch(p.filePath);
          if (!res.ok) { addUnavailablePage(p.label); continue; }
          const buf = new Uint8Array(await res.arrayBuffer());
          let pathname = p.storagePath || p.filePath;
          try { pathname = decodeURIComponent(new URL(p.filePath).pathname); } catch { /* storage key */ }
          const contentType = String(p.mimeType || res.headers.get("content-type") || "").split(";")[0].toLowerCase();
          const isPdf = contentType === "application/pdf" || /\.pdf$/i.test(pathname);
          const isPng = contentType === "image/png" || /\.png$/i.test(pathname);
          const isJpg = contentType === "image/jpeg" || /\.(jpe?g)$/i.test(pathname);

          if (isPdf) {
            const srcDoc = await PDFDocument.load(buf, { ignoreEncryption: true });
            const copied = await pdf.copyPages(srcDoc, srcDoc.getPageIndices());
            copied.forEach(page => pdf.addPage(page));
          } else if (isPng || isJpg) {
            const { bytes: compBytes, isJpg: compIsJpg } = await compressImageForPdf(buf, contentType || (isPng ? "image/png" : "image/jpeg"));
            const img = compIsJpg ? await pdf.embedJpg(compBytes) : await pdf.embedPng(compBytes);
            const maxW = A4_W - MARGIN * 2;
            const isPhoto = p.kind === "photo";
            const maxH = A4_H - (isPhoto ? 230 : MARGIN * 2);
            const scale = Math.min(maxW / img.width, maxH / img.height);
            const drawW = img.width * scale;
            const drawH = img.height * scale;
            const page = pdf.addPage([A4_W, A4_H]);
            if (isPhoto) {
              const sapSuffix = p.sapCode ? ` | ${p.sapCode}` : "";
              page.drawText(
                fitText(`${p.storeName || "Store"} | ${p.storeCode || "—"}${sapSuffix}`, 72),
                { x: MARGIN, y: A4_H - 72, size: 13, color: rgb(0.08, 0.12, 0.18) },
              );
              if (p.caption) page.drawText(fitText(p.caption, 90), { x: MARGIN, y: 52, size: 9, color: rgb(0.35, 0.39, 0.45) });
            }
            page.drawImage(img, { x: (A4_W - drawW) / 2, y: isPhoto ? 70 + (maxH - drawH) / 2 : (A4_H - drawH) / 2, width: drawW, height: drawH });
          } else {
            throw new Error(`Unsupported packet file type: ${contentType || pathname}`);
          }
        } else {
          const pageContainer = document.querySelector(`[data-packet-page="${p.id}"]`) as HTMLElement | null;
          if (!pageContainer) throw new Error(`Missing rendered document page: ${p.label}`);

          const docEl = (pageContainer.querySelector(".invoice-print, .estimate-print, .summary-print") as HTMLElement) || pageContainer;
          const imgs = Array.from(docEl.querySelectorAll("img"));
          await Promise.all(imgs.map(img => {
            if (img.complete && img.naturalWidth > 0) return Promise.resolve();
            return new Promise<void>((resolve) => {
              img.onload = () => resolve();
              img.onerror = () => resolve();
              setTimeout(resolve, 800);
            });
          }));

          const prevScrollY = window.scrollY;
          const prevScrollX = window.scrollX;
          window.scrollTo(0, 0);

          const canvas = await html2canvas(docEl, {
            scale: 2,
            useCORS: true,
            backgroundColor: "#ffffff",
            logging: false,
            scrollX: 0,
            scrollY: 0,
          });

          window.scrollTo(prevScrollX, prevScrollY);

          const cW = canvas.width;
          const cH = canvas.height;
          const a4Aspect = PRINTABLE_H / PRINTABLE_W;
          const pageCanvasH = Math.round(cW * a4Aspect);
          const rawDrawH = PRINTABLE_W * (cH / cW);

          // Check if this document should be fitted onto a single page:
          // 1. User selected targetFitPages === 1 AND document height is reasonably within 1 page (<= 35% overflow)
          // 2. Document naturally fits on 1 page (<= 4% overflow)
          const shouldFitSinglePage = p.kind === "summary" || (targetFitPages === 1 && rawDrawH <= PRINTABLE_H * 1.35) || rawDrawH <= PRINTABLE_H * 1.04;

          if (shouldFitSinglePage) {
            const fitScale = Math.min(1, PRINTABLE_H / rawDrawH);
            const drawW = PRINTABLE_W * fitScale;
            const drawH = rawDrawH * fitScale;
            const dataUrl = canvas.toDataURL("image/jpeg", 0.95);
            const bytes = dataUrlToBytes(dataUrl);
            const img = await pdf.embedJpg(bytes);

            const page = pdf.addPage([A4_W, A4_H]);
            page.drawImage(img, {
              x: PRINT_MARGIN + (PRINTABLE_W - drawW) / 2,
              y: A4_H - PRINT_MARGIN - drawH,
              width: drawW,
              height: drawH,
            });
          } else {
            // Multi-page slicing at clean row boundaries
            const docRect = docEl.getBoundingClientRect();
            const rowEls = Array.from(docEl.querySelectorAll("[data-pdf-row], .invoice-footer-block, .estimate-footer-block, .estimate-store-section"));
            const scaleFactor = cH / (docRect.height || 1);
            const rowBottoms = rowEls.map(el => {
              const r = el.getBoundingClientRect();
              return Math.round((r.bottom - docRect.top) * scaleFactor);
            }).filter(y => y > 0 && y < cH).sort((a, b) => a - b);

            // Capture the table column header row to repeat on continuation pages
            const colHeaderEl = docEl.querySelector("[data-pdf-col-header='true']");
            let colHeaderCanvas: HTMLCanvasElement | null = null;
            let colHeaderH = 0;
            if (colHeaderEl) {
              const chRect = colHeaderEl.getBoundingClientRect();
              const chTop = Math.round((chRect.top - docRect.top) * scaleFactor);
              colHeaderH = Math.round(chRect.height * scaleFactor);
              if (colHeaderH > 0 && chTop >= 0 && chTop + colHeaderH <= cH) {
                colHeaderCanvas = document.createElement("canvas");
                colHeaderCanvas.width = cW;
                colHeaderCanvas.height = colHeaderH;
                const chCtx = colHeaderCanvas.getContext("2d");
                if (chCtx) {
                  chCtx.fillStyle = "#ffffff";
                  chCtx.fillRect(0, 0, cW, colHeaderH);
                  chCtx.drawImage(canvas, 0, chTop, cW, colHeaderH, 0, 0, cW, colHeaderH);
                }
              }
            }

            const slices: { startY: number; height: number; isContinuation: boolean }[] = [];
            let currentY = 0;

            while (currentY < cH) {
              const isContinuation = currentY > 0;
              const repeatH = (isContinuation && colHeaderCanvas) ? colHeaderH : 0;
              const availableContentH = pageCanvasH - repeatH;
              const remainingH = cH - currentY;

              if (remainingH <= availableContentH * 1.05) {
                slices.push({ startY: currentY, height: remainingH, isContinuation });
                break;
              }

              const targetSplitY = currentY + availableContentH;
              const candidate = rowBottoms.filter(b => b > currentY + availableContentH * 0.55 && b <= targetSplitY).pop();
              const splitY = candidate || targetSplitY;
              const sliceH = splitY - currentY;
              slices.push({ startY: currentY, height: sliceH, isContinuation });
              currentY = splitY;
            }

            for (const slice of slices) {
              const sliceRepeatH = (slice.isContinuation && colHeaderCanvas) ? colHeaderH : 0;
              const totalSliceH = slice.height + sliceRepeatH;

              const sliceCanvas = document.createElement("canvas");
              sliceCanvas.width = cW;
              sliceCanvas.height = totalSliceH;
              const sCtx = sliceCanvas.getContext("2d");
              if (sCtx) {
                sCtx.fillStyle = "#ffffff";
                sCtx.fillRect(0, 0, cW, totalSliceH);

                if (sliceRepeatH > 0 && colHeaderCanvas) {
                  sCtx.drawImage(colHeaderCanvas, 0, 0);
                }
                sCtx.drawImage(canvas, 0, slice.startY, cW, slice.height, 0, sliceRepeatH, cW, slice.height);
              }

              const dataUrl = sliceCanvas.toDataURL("image/jpeg", 0.95);
              const bytes = dataUrlToBytes(dataUrl);
              const img = await pdf.embedJpg(bytes);

              const drawW = PRINTABLE_W;
              const drawH = PRINTABLE_W * (totalSliceH / cW);
              const page = pdf.addPage([A4_W, A4_H]);
              page.drawImage(img, {
                x: PRINT_MARGIN,
                y: A4_H - PRINT_MARGIN - drawH,
                width: drawW,
                height: drawH,
              });
            }
          }
        }
      } catch (err) {
        console.warn(`[packet-pdf] Failed to add page ${p.label}:`, err);
        if (p.kind === "estimate" || p.kind === "invoice") throw err;
        addUnavailablePage(p.label);
      }
    }

    if (pdf.getPageCount() === 0) {
      throw new Error("No pages could be assembled into a PDF. Check that documents are loaded.");
    }

    const invSeq = extractInvoiceSequence(packet.invoice?.invoiceNumber);
    const poNum = extractPoNumber(packet.invoice?.poNumber || packet.estimate?.poNumber);
    const docTitle = scope === "invoice" ? `Inv_${invSeq}` : `Inv_${invSeq}_PO_${poNum}`;
    const docSubject = scope === "invoice" ? "Tax Invoice" : "Invoice Packet";

    pdf.setTitle(docTitle);
    pdf.setSubject(docSubject);
    pdf.setAuthor("Sunrise Media");
    pdf.setCreator("Sunrise Media ERP");
    pdf.setProducer("Sunrise Media ERP");
    pdf.setCreationDate(new Date());
    pdf.setModificationDate(new Date());

    const pdfBytes = await pdf.save();
    return new Blob([pdfBytes as BlobPart], { type: "application/pdf" });
  };

  const handleUploadTransportReceipt = async (file: File) => {
    if (!uploadTargetStore || !packet?.estimate?.id) return;
    const estId = packet.estimate.id;
    const sc = uploadTargetStore.storeCode || "";
    setUploadingTransportStoreCode(sc || "project");
    try {
      let savedPath = "";
      if (isBoltMode) {
        const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
        const storagePath = `estimate-${estId}/transport/${Date.now()}-${safeName}`;
        const { storagePath: uploadedPath } = await uploadToStorage("execution-documents", storagePath, file);
        savedPath = uploadedPath;
      } else {
        const fd = new FormData();
        fd.append("file", file);
        fd.append("estimateId", String(estId));
        if (sc) fd.append("storeCode", sc);
        fd.append("documentType", "transport_receipt");
        fd.append("metadata", JSON.stringify({
          storeCode: sc,
          storeName: uploadTargetStore.storeName,
          storeId: uploadTargetStore.storeId,
        }));
        const res = await fetch("/api/operations/execution-documents/upload", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: fd,
        });
        if (res.ok) {
          const body = await res.json();
          savedPath = body.filePath || body.storagePath;
        } else {
          throw new Error("Upload failed");
        }
      }

      await registerExecutionDocument(token, {
        estimateId: estId,
        storeCode: sc,
        documentType: "transport_receipt",
        filePath: savedPath,
        originalFileName: file.name,
        mimeType: file.type || null,
        fileSize: file.size || null,
        uploadedVia: "invoice_packet",
        metadata: {
          storeName: uploadTargetStore.storeName,
          storeCode: sc,
          storeId: uploadTargetStore.storeId,
          uploadedAt: new Date().toISOString(),
        },
        companyId: packet.estimate.companyId || 1,
      });

      setGenerationNotice(`Transport receipt for ${uploadTargetStore.storeName} uploaded successfully.`);
      setRetryNonce(n => n + 1);
    } catch (err: any) {
      console.error("[transport-receipt-upload]", err);
      alert("Failed to upload transport receipt: " + (err?.message || err));
    } finally {
      setUploadingTransportStoreCode(null);
      setUploadTargetStore(null);
    }
  };

  const handleTriggerUploadTransportReceipt = (req: any) => {
    setUploadTargetStore({
      storeId: req.storeId,
      storeCode: req.storeCode,
      storeName: req.storeName,
    });
    if (transportInputRef.current) {
      transportInputRef.current.value = "";
      transportInputRef.current.click();
    }
  };

  const handleDownloadPdf = async (scope: "all" | "invoice" = "all", force = false) => {
    if (!packet) return;
    if (buildingRef.current) return; // prevent duplicate concurrent PDF jobs
    buildingRef.current = true;
    setGenerationError(null);
    setGenerationNotice(null);

    if (scope === "all" && !force) {
      const gaps = computeMissing();
      if (gaps.length) {
        setMissingDocs(gaps);
        buildingRef.current = false;
        return;
      } else {
        setMissingDocs(null);
      }
    }

    setBuilding(true);
    try {
      const blob = await buildInvoicePacketPdf(scope);
      if (!blob || blob.size === 0) {
        throw new Error("The generated PDF was empty. Please check that the packet documents are loaded and try again.");
      }
      const invSeq = extractInvoiceSequence(packet.invoice?.invoiceNumber);
      const poNum = extractPoNumber(packet.invoice?.poNumber || packet.estimate?.poNumber);
      const filename = scope === "invoice" ? `Inv_${invSeq}.pdf` : `Inv_${invSeq}_PO_${poNum}.pdf`;
      const title = scope === "invoice" ? `Tax Invoice (${filename})` : `Invoice Packet (${filename})`;

      // Show the compiled PDF in the in-app viewer (same flow as Print Packet).
      // A direct anchor-click download after the long async PDF build can be
      // treated as an untrusted gesture by the browser — Safari in particular
      // then navigates to the blob: URL, producing a blank tab. The viewer
      // modal always displays the real PDF and offers fresh-gesture
      // Print / Download buttons.
      if (viewerModal?.url) {
        const staleUrl = viewerModal.url;
        window.setTimeout(() => URL.revokeObjectURL(staleUrl), 1000);
      }
      const url = URL.createObjectURL(blob);
      setViewerModal({ url, blob, filename, title, scope });
      setGenerationNotice(`Compiled ${filename}. Use the viewer controls to print or download.`);
    } catch (err: any) {
      console.error("[packet-pdf] Download error:", err);
      setGenerationError(err?.message || "PDF generation failed. Please try again.");
    } finally {
      setBuilding(false);
      buildingRef.current = false;
    }
  };

  const handlePrintPacket = async (scope: "all" | "invoice" = "all", force = false) => {
    if (!packet) return;
    if (buildingRef.current) return; // prevent duplicate concurrent PDF jobs
    buildingRef.current = true;
    setGenerationError(null);
    setGenerationNotice(null);

    if (scope === "all" && !force) {
      const gaps = computeMissing();
      if (gaps.length) {
        setMissingDocs(gaps);
        buildingRef.current = false;
        return;
      } else {
        setMissingDocs(null);
      }
    }

    setBuilding(true);
    try {
      const blob = await buildInvoicePacketPdf(scope);
      const url = URL.createObjectURL(blob);
      const invSeq = extractInvoiceSequence(packet.invoice?.invoiceNumber);
      const poNum = extractPoNumber(packet.invoice?.poNumber || packet.estimate?.poNumber);
      const filename = scope === "invoice" ? `Inv_${invSeq}.pdf` : `Inv_${invSeq}_PO_${poNum}.pdf`;
      const title = scope === "invoice" ? `Tax Invoice (${filename})` : `Invoice Packet (${filename})`;

      // Open in-app PDF Viewer & Print Modal displaying compiled PDF. Strictly NO window.open.
      setViewerModal({
        url,
        blob,
        filename,
        title,
        scope,
      });
      setGenerationNotice(`Compiled ${filename}. Use the viewer controls to print or download.`);
    } catch (err: any) {
      console.error("[packet-pdf] Print generation error:", err);
      setGenerationError(err?.message || "PDF generation failed. Please try again.");
    } finally {
      setBuilding(false);
      buildingRef.current = false;
    }
  };

  const handleCloseViewerModal = () => {
    if (viewerModal?.url) {
      const urlToRevoke = viewerModal.url;
      window.setTimeout(() => URL.revokeObjectURL(urlToRevoke), 1000);
    }
    setViewerModal(null);
  };

  const handleTriggerViewerPrint = () => {
    try {
      const frame = document.getElementById("packet-preview-embed-frame") as HTMLIFrameElement;
      if (frame?.contentWindow) {
        frame.contentWindow.focus();
        frame.contentWindow.print();
        return;
      }
    } catch (e) {
      console.warn("Direct iframe print blocked:", e);
    }
    window.print();
  };

  const included = pages.filter(p => p.included);

  if (pdfMode === "invoice" || pdfMode === "estimate" || pdfMode === "summary") {
    return <div style={{ background: "white", padding: 0, margin: 0 }}>
      {!packet ? <div style={{ padding: 40, textAlign: "center", color: "#666" }}>
        {packetError ? <div>
          <p style={{ marginBottom: 12 }}>{packetError}</p>
          <button onClick={() => setRetryNonce(n => n + 1)} style={{ padding: "8px 16px", background: "#f97316", color: "white", border: 0, borderRadius: 8, cursor: "pointer", fontWeight: 600 }}>Try Again</button>
        </div> : "Loading…"}
      </div>
        : pdfMode === "summary" ? <InvoiceSummaryDocument packet={packet} sellerProfile={sellerProfile} pages={pages} />
        : pdfMode === "invoice" ? <InvoicePacketDocument packet={packet} sellerProfile={sellerProfile} assetToken={token} />
        : <EstimatePacketPage packet={packet} sellerProfile={sellerProfile} assetToken={token} />}
    </div>;
  }

  return (
    <div className="space-y-6 print:space-y-0">
      <div className="print:hidden">
        <h1 className="text-2xl md:text-3xl font-bold tracking-tight text-slate-900 flex items-center gap-2">
          <Package className="w-7 h-7 text-orange-600" /> Invoice Packet Builder
        </h1>
        <p className="text-slate-500 text-sm mt-1">Select an invoice → auto-collect PO, estimate, DC, photos → generate one client-ready PDF.</p>
      </div>

      <div className="packet-layout grid grid-cols-1 lg:grid-cols-12 gap-6 print:block">
        {/* Sidebar: invoice picker + page list (hidden on print) */}
        <div className={`${fromUrl ? "lg:col-span-3" : "lg:col-span-4"} space-y-3 print:hidden`}>
          {!fromUrl && (
            <>
              <div className="glass-panel p-3 flex items-center gap-2">
                <Search className="w-4 h-4 text-slate-400" />
                <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search invoice / party" className="bg-transparent border-0 outline-none text-sm flex-1" />
              </div>

              <div className="glass-panel overflow-hidden max-h-[40vh] overflow-y-auto">
                {loading ? (
                  <div className="p-6 text-center text-sm text-slate-500">Loading…</div>
                ) : filtered.length === 0 ? (
                  <div className="p-6 text-center text-sm text-slate-500">No invoices</div>
                ) : (
                  <div className="divide-y divide-slate-100">
                    {filtered.map(inv => (
                      <button
                        key={inv.id}
                        onClick={() => {
                          setSelectedId(inv.id);
                          const u = new URL(window.location.href);
                          u.searchParams.set("id", String(inv.id));
                          window.history.replaceState(null, "", u.toString());
                        }}
                        className={`w-full text-left px-3 py-2 hover:bg-slate-50 transition ${selectedId === inv.id ? "bg-orange-50" : ""}`}
                      >
                        <p className="font-mono text-xs font-bold">{inv.invoiceNumber}</p>
                        <p className="text-xs text-slate-600 truncate">{inv.partyName}</p>
                        <p className="text-xs text-slate-400">{formatCurrency(inv.totalAmount)}</p>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}

          {packet && (
            <div className="glass-panel overflow-hidden">
              <div className="px-3 py-2.5 border-b border-slate-200 bg-slate-50 space-y-2">
                <div className="flex items-center justify-between">
                  <div>
                    <span className="font-bold text-xs text-slate-700">Invoice Summary</span>
                    <span className="block text-[10px] text-slate-400">Email-ready utility</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={handleCopySummary}
                      className="flex items-center gap-1 px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold transition shadow-sm"
                      title="Copy complete email summary to clipboard"
                    >
                      {copyStatus === "Copied ✓" ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                      {copyStatus === "Copied ✓" ? "Copied ✓" : "Copy Summary"}
                    </button>
                    {copyStatus && copyStatus !== "Copied ✓" && (
                      <span className="text-[11px] font-bold text-slate-600">{copyStatus}</span>
                    )}
                  </div>
                </div>
                <div className="flex items-center justify-between pt-1.5 border-t border-slate-200">
                  <span className="font-bold text-xs text-slate-700">Tax Invoice</span>
                  <div className="flex gap-1.5">
                    <button
                      onClick={() => handlePrintPacket("invoice", false)}
                      disabled={building}
                      className="flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-60 text-white text-xs font-semibold"
                      title="Print Tax Invoice (A4 Portrait)"
                    >
                      <Printer className="w-3 h-3" /> Print
                    </button>
                    <button
                      onClick={() => handleDownloadPdf("invoice", false)}
                      disabled={building}
                      className="flex items-center gap-1 px-2 py-1 rounded bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white text-xs font-semibold"
                      title="Download Tax Invoice PDF"
                    >
                      <FileDown className="w-3 h-3" /> Invoice PDF
                    </button>
                  </div>
                </div>
                <div className="flex items-center justify-between pt-1.5 border-t border-slate-200">
                  <span className="font-bold text-xs text-slate-700">Submission</span>
                  <div className="flex items-center gap-1.5">
                    {submitStatus && <span className="text-[11px] font-bold text-emerald-700">{submitStatus}</span>}
                    {(() => {
                      const est = packet?.estimate;
                      const estStatus = String(est?.status || "").toLowerCase();
                      const alreadySubmitted = estStatus === "archived" || estStatus === "submitted";
                      if (!est) {
                        return (
                          <button
                            type="button"
                            disabled
                            title="No estimate is linked to this invoice, so there is nothing to mark as submitted."
                            className="flex items-center gap-1 px-2.5 py-1 rounded bg-slate-200 text-slate-400 text-xs font-semibold cursor-not-allowed"
                          >
                            <CheckCircle2 className="w-3 h-3" /> Mark as Submitted
                          </button>
                        );
                      }
                      if (alreadySubmitted) {
                        return (
                          <span
                            title={`Estimate ${est.estimateNumber || ""} is already submitted`}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-purple-700 text-white text-xs font-bold shadow-sm"
                          >
                            <CheckCircle2 className="w-3 h-3" /> Submitted
                          </span>
                        );
                      }
                      return (
                        <button
                          type="button"
                          onClick={handleMarkEstimateSubmitted}
                          disabled={submittingEstimate}
                          title={`Mark estimate ${est.estimateNumber || ""} as Submitted`}
                          className="flex items-center gap-1 px-2.5 py-1 rounded bg-purple-700 hover:bg-purple-600 disabled:opacity-60 text-white text-xs font-semibold transition shadow-sm"
                        >
                          {submittingEstimate ? <Loader2 className="w-3 h-3 animate-spin" /> : <CheckCircle2 className="w-3 h-3" />}
                          {submittingEstimate ? "Submitting…" : "Mark as Submitted"}
                        </button>
                      );
                    })()}
                  </div>
                </div>
                <div className="flex items-center justify-between pt-1.5 border-t border-slate-200">
                  <span className="font-bold text-xs text-slate-700">Packet ({included.length})</span>
                  <div className="flex gap-1.5">
                    <button
                      onClick={() => handlePrintPacket("all", true)}
                      disabled={building || included.length === 0}
                      className="flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-60 text-white text-xs font-semibold"
                      title="Print Invoice Packet (all pages)"
                    >
                      <Printer className="w-3 h-3" /> Print Packet
                    </button>
                    <button
                      onClick={() => handleDownloadPdf("all", true)}
                      disabled={building || included.length === 0}
                      className="flex items-center gap-1 px-2.5 py-1 rounded bg-orange-600 hover:bg-orange-700 disabled:opacity-60 text-white text-xs font-semibold"
                      title="Generate a single client-ready PDF in submission order"
                    >
                      {building ? <Loader2 className="w-3 h-3 animate-spin" /> : <FileDown className="w-3 h-3" />} Packet PDF
                    </button>
                  </div>
                </div>
              </div>
              <div className="divide-y divide-slate-100 max-h-[40vh] overflow-y-auto">
                {pages.map((p, idx) => (
                  <div key={p.id} className="px-3 py-2 flex items-center gap-2">
                    <div className="flex-1 text-xs truncate" title={p.label}>{idx + 1}. {p.label}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Main: packet preview */}
        <div className={`packet-preview-column ${fromUrl ? "lg:col-span-9" : "lg:col-span-8"} print:col-span-12`}>
          {!selectedId ? (
            <div className="glass-panel p-12 text-center text-slate-500 print:hidden">
              <Package className="w-10 h-10 mx-auto mb-3 text-slate-300" />
              Select an invoice to assemble its packet.
            </div>
          ) : packetError ? (
            <div className="glass-panel p-8 text-center">
              <AlertTriangle className="w-10 h-10 mx-auto mb-3 text-amber-500" />
              <p className="text-sm font-semibold text-slate-700 mb-1">Could not load this invoice packet</p>
              <p className="text-xs text-slate-500 mb-4 max-w-md mx-auto">{packetError}</p>
              <button onClick={() => setRetryNonce(n => n + 1)} className="inline-flex items-center gap-1.5 px-4 py-2 bg-orange-500 hover:bg-orange-600 text-white rounded-lg text-sm font-semibold transition">
                <RotateCw className="w-3.5 h-3.5" /> Try Again
              </button>
            </div>
          ) : !packet ? (
            <div className="glass-panel p-8 text-center text-slate-500">
              {packetLoading ? <div className="flex flex-col items-center gap-2"><Loader2 className="w-5 h-5 animate-spin text-orange-500" /> <span className="text-sm">Loading packet…</span></div> : "Loading packet…"}
            </div>
          ) : (
            <div className="space-y-6 packet-print-root" data-print-document="true">
              <input
                ref={transportInputRef}
                type="file"
                accept=".jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf"
                className="hidden"
                onChange={e => {
                  if (e.target.files?.[0]) handleUploadTransportReceipt(e.target.files[0]);
                  e.target.value = "";
                }}
              />

              {generationError && (
                <div className="glass-panel p-4 border border-rose-300 bg-rose-50 text-rose-900 rounded-xl print:hidden flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
                    <div>
                      <p className="font-bold text-sm">PDF Generation Notice</p>
                      <p className="text-xs text-rose-700 mt-0.5">{generationError}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => handleDownloadPdf("all", true)}
                      disabled={building}
                      className="px-2.5 py-1 bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs rounded transition"
                    >
                      Try Again
                    </button>
                    <button
                      onClick={() => setGenerationError(null)}
                      className="px-2 py-1 text-xs text-rose-600 hover:text-rose-800"
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              )}

              {generationNotice && (
                <div className="glass-panel p-3 border border-emerald-300 bg-emerald-50 text-emerald-900 rounded-xl print:hidden flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                    <span>{generationNotice}</span>
                  </div>
                  <button onClick={() => setGenerationNotice(null)} className="text-xs text-emerald-700 hover:underline">✕</button>
                </div>
              )}

              {/* Outstation Transport Receipts Reminder */}
              {transportCompliance && transportCompliance.hasOutstation && (
                <div className={`glass-panel p-4 border rounded-xl print:hidden ${
                  transportCompliance.pendingCount > 0 ? "border-amber-300 bg-amber-50/90" : "border-emerald-200 bg-emerald-50/80"
                }`}>
                  <div className="flex items-start gap-3">
                    <Truck className={`w-5 h-5 shrink-0 mt-0.5 ${transportCompliance.pendingCount > 0 ? "text-amber-600" : "text-emerald-600"}`} />
                    <div className="flex-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className={`font-bold text-sm ${transportCompliance.pendingCount > 0 ? "text-amber-950" : "text-emerald-950"}`}>
                          Outstation Transportation — Transport Receipts
                        </h3>
                        <span className={`px-2 py-0.5 rounded text-xs font-bold ${
                          transportCompliance.pendingCount > 0 ? "bg-amber-100 text-amber-800 border border-amber-300" : "bg-emerald-100 text-emerald-800 border border-emerald-300"
                        }`}>
                          {transportCompliance.pendingCount > 0 ? `${transportCompliance.pendingCount} Pending` : "Uploaded ✓"}
                        </span>
                      </div>

                      <div className="mt-3 space-y-2">
                        {transportCompliance.requirements.map((req, idx) => {
                          if (req.transportMode !== "outstation") return null;
                          return (
                            <div key={idx} className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-lg bg-white/80 border border-slate-200 text-xs">
                              <div className="space-y-0.5 min-w-[200px]">
                                <div className="font-bold text-slate-800">{req.storeName} {req.storeCode ? `(${req.storeCode})` : ""}</div>
                                <div className="text-slate-600 font-medium">
                                  {req.origin} → {req.destination} {req.distanceKm ? `· ${req.distanceKm} KM` : ""} {req.transportAmount ? `· ₹${req.transportAmount.toLocaleString("en-IN")}` : ""}
                                </div>
                                {req.status === "Pending" && (
                                  <div className="text-rose-600 font-semibold mt-0.5">Transport Receipt not attached</div>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-2">
                                <span className={`px-2 py-1 rounded font-bold text-xs ${
                                  req.status === "Uploaded" ? "bg-emerald-100 text-emerald-700" : "bg-rose-100 text-rose-700"
                                }`}>
                                  {req.status === "Uploaded" ? "Uploaded ✓" : "Pending"}
                                </span>
                                {req.status === "Pending" ? (
                                  <button
                                    type="button"
                                    onClick={() => handleTriggerUploadTransportReceipt(req)}
                                    disabled={uploadingTransportStoreCode !== null}
                                    className="px-2.5 py-1 bg-amber-600 hover:bg-amber-700 text-white rounded font-bold text-xs flex items-center gap-1 shadow-sm transition"
                                  >
                                    <Upload className="w-3 h-3" /> {uploadingTransportStoreCode === (req.storeCode || "project") ? "Uploading…" : "Upload Receipt"}
                                  </button>
                                ) : (req.receiptDoc?.filePath || req.invoiceDoc?.filePath) ? (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const path = req.receiptDoc?.filePath || req.invoiceDoc?.filePath;
                                      if (path) {
                                        openExecutionDocument(
                                          path,
                                          false,
                                          packet?.estimate?.id,
                                          false,
                                          req.receiptDoc?.id ? Number(req.receiptDoc.id) : undefined
                                        ).catch(err => alert(err?.message || "Could not open transport receipt"));
                                      }
                                    }}
                                    className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded font-semibold text-xs inline-flex items-center gap-1 cursor-pointer transition shadow-sm"
                                  >
                                    <FileText className="w-3 h-3" /> View Receipt
                                  </button>
                                ) : null}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </div>
              )}
              {/* Brand-Wise Invoice Packet Requirements Banner */}
              <div className="glass-panel p-3 border border-slate-200 bg-white rounded-xl print:hidden flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-bold text-slate-700">Packet Requirements:</span>
                  <span className={`px-2 py-0.5 rounded text-[11px] font-bold ${
                    reqSource === "client_brand_override" ? "bg-blue-100 text-blue-700 border border-blue-200"
                    : reqSource === "brand" ? "bg-emerald-100 text-emerald-700 border border-emerald-200"
                    : reqSource === "parent_brand" ? "bg-amber-100 text-amber-700 border border-amber-200"
                    : "bg-slate-100 text-slate-600 border border-slate-200"
                  }`}>
                    {reqSource === "client_brand_override" ? "Client-Specific Override"
                     : reqSource === "brand" ? "Custom Brand Configuration"
                     : reqSource === "parent_brand" ? "Inherited from Parent Brand"
                     : "System Defaults"}
                  </span>
                  <span className="text-slate-500 text-[11px]">
                    ({Object.values(packetRequirements).filter(Boolean).length} compulsory documents: {[
                      packetRequirements.taxInvoice ? "Invoice" : null,
                      packetRequirements.estimate ? "Estimate" : null,
                      packetRequirements.purchaseOrder ? "PO" : null,
                      packetRequirements.installationPhotos ? "Photos" : null,
                      packetRequirements.signedWcc ? "Signed WCC" : null,
                      packetRequirements.generatedWcc ? "Generated WCC" : null,
                      packetRequirements.transportReceipt ? "Transport" : null,
                      packetRequirements.otherDocs ? "Other" : null,
                    ].filter(Boolean).join(", ")})
                  </span>
                </div>
              </div>

              {missingDocs && missingDocs.length > 0 && (
                <div className="glass-panel p-5 border border-amber-200 bg-amber-50 rounded-xl print:hidden">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                    <div className="flex-1">
                      <h3 className="font-bold text-sm text-amber-900">Missing documents</h3>
                      <p className="text-xs text-amber-700 mt-1 mb-3">Review these gaps by store before creating the client handover.</p>
                      <ul className="grid gap-2 text-xs text-amber-900">
                        {missingDocs.map((g, i) => (
                          <li key={i} className="rounded-lg bg-white/70 border border-amber-200 p-3"><b className="block mb-1">{g.store}</b>{g.missing.map(item => <span key={item} className="block text-rose-700">✕ {item}</span>)}</li>
                        ))}
                      </ul>
                      <div className="mt-3 flex flex-wrap gap-2">
                        <button onClick={() => handlePrintPacket("all", true)} className="px-3 py-2 rounded-md bg-slate-800 hover:bg-slate-700 text-white text-xs font-semibold flex items-center gap-1.5"><Printer className="w-3.5 h-3.5" /> Print Anyway</button>
                        <button onClick={() => handleDownloadPdf("all", true)} className="px-3 py-2 rounded-md bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold flex items-center gap-1.5"><FileDown className="w-3.5 h-3.5" /> Generate Anyway</button>
                        <button onClick={() => window.location.href = packet.estimate?.id ? `/operations?estimateId=${packet.estimate.id}#documents` : "/operations#documents"} className="px-3 py-2 rounded-md border border-amber-300 bg-white text-amber-900 text-xs font-semibold">Go Upload Documents</button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Invoice Summary — Dedicated Email Utility (Screen only, hidden on print, not part of packet PDF) */}
              <InvoiceSummaryDocument packet={packet} sellerProfile={sellerProfile} pages={pages} onCopySuccess={() => setCopyStatus("Copied ✓")} />

              {/* Excel/Word-style Page Setup Toolbar */}
              <div className="glass-panel p-3 border border-slate-200 bg-slate-50/90 rounded-xl mb-4 flex flex-wrap items-center justify-between gap-3 print:hidden">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-slate-700 tracking-wider">
                    <SlidersHorizontal className="w-3.5 h-3.5 text-orange-600" />
                    <span>PAGE SETUP:</span>
                  </div>

                  {/* Scale Presets */}
                  <div className="flex items-center gap-1 bg-white border border-slate-200 rounded-lg p-0.5">
                    <span className="text-[10px] uppercase font-bold text-slate-400 px-1.5">Scale:</span>
                    {[100, 90, 85, 75, 70].map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => handleUpdatePrintScale(s, true)}
                        className={`px-2 py-0.5 text-xs font-semibold rounded transition ${
                          printScale === s && targetFitPages === null
                            ? "bg-orange-500 text-white shadow-sm"
                            : "text-slate-600 hover:bg-slate-100"
                        }`}
                      >
                        {s}%
                      </button>
                    ))}
                  </div>

                  {/* Quick Fit Presets */}
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => handleFitToPages(1)}
                      className={`px-2.5 py-1 text-xs font-semibold rounded-md border transition ${
                        targetFitPages === 1
                          ? "bg-orange-500 text-white border-orange-600 shadow-sm"
                          : "bg-white hover:bg-slate-50 text-slate-700 border-slate-300"
                      }`}
                    >
                      Fit to 1 Page
                    </button>
                    <button
                      type="button"
                      onClick={() => handleFitToPages(2)}
                      className={`px-2.5 py-1 text-xs font-semibold rounded-md border transition ${
                        targetFitPages === 2
                          ? "bg-orange-500 text-white border-orange-600 shadow-sm"
                          : "bg-white hover:bg-slate-50 text-slate-700 border-slate-300"
                      }`}
                    >
                      Fit to 2 Pages
                    </button>
                    <button
                      type="button"
                      onClick={() => handleFitToPages(3)}
                      className={`px-2.5 py-1 text-xs font-semibold rounded-md border transition ${
                        targetFitPages === 3
                          ? "bg-orange-500 text-white border-orange-600 shadow-sm"
                          : "bg-white hover:bg-slate-50 text-slate-700 border-slate-300"
                      }`}
                    >
                      Fit to 3 Pages
                    </button>
                  </div>

                  {/* Density toggle */}
                  <div className="flex items-center gap-1 bg-white border border-slate-200 rounded-lg p-0.5">
                    <span className="text-[10px] uppercase font-bold text-slate-400 px-1.5">Density:</span>
                    <button
                      type="button"
                      onClick={() => handleUpdatePrintMode("normal")}
                      className={`px-2 py-0.5 text-xs font-semibold rounded transition ${
                        printMode === "normal" ? "bg-slate-800 text-white shadow-sm" : "text-slate-600 hover:bg-slate-100"
                      }`}
                    >
                      Normal
                    </button>
                    <button
                      type="button"
                      onClick={() => handleUpdatePrintMode("compact")}
                      className={`px-2 py-0.5 text-xs font-semibold rounded transition ${
                        printMode === "compact" ? "bg-slate-800 text-white shadow-sm" : "text-slate-600 hover:bg-slate-100"
                      }`}
                    >
                      Compact
                    </button>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handlePrintPacket("all", true)}
                    disabled={building}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-orange-600 hover:bg-orange-700 disabled:opacity-60 text-white text-xs font-bold shadow-sm transition"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    <span>Print Packet ({targetFitPages ? `Fit to ${targetFitPages} Page${targetFitPages > 1 ? "s" : ""}` : `${printScale}%`})</span>
                  </button>
                </div>
              </div>

              {included.map((p, idx) => (
                <div key={p.id} className={`packet-page bg-white border border-slate-200 print:border-0 rounded-lg shadow-sm print:shadow-none ${idx < included.length - 1 ? "packet-page-break" : ""}`}>
                  <div className="px-4 py-2 border-b border-slate-100 bg-slate-50 text-xs font-bold text-slate-500 uppercase tracking-wider flex items-center justify-between print:hidden">
                    <span>Page {idx + 1}: {p.label}</span>
                    {p.kind === "invoice" && (
                      <div className="flex items-center gap-1.5">
                        <button
                          onClick={() => handlePrintPacket("invoice", false)}
                          disabled={building}
                          className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-white text-xs font-semibold flex items-center gap-1"
                        >
                          <Printer className="w-3 h-3" /> Print Invoice
                        </button>
                        <button
                          onClick={() => handleDownloadPdf("invoice", false)}
                          disabled={building}
                          className="px-2 py-1 rounded bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold flex items-center gap-1"
                        >
                          <FileDown className="w-3 h-3" /> Invoice PDF
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="p-6 print:p-0" data-packet-page={p.id}>
                    {p.kind === "invoice" && (
                      <div style={{ maxWidth: "800px", margin: "0 auto", overflowX: "auto" }}>
                        <InvoicePacketDocument packet={packet} sellerProfile={sellerProfile} assetToken={token} />
                      </div>
                    )}
                    {p.kind === "estimate" && (
                      <div style={{ maxWidth: "800px", margin: "0 auto", overflowX: "auto" }}>
                        <EstimatePacketPage packet={packet} sellerProfile={sellerProfile} assetToken={token} />
                      </div>
                    )}
                    {(p.kind === "po" || p.kind === "project" || p.kind === "photo" || p.kind === "wcc" || p.kind === "store-file") && (
                      <DocumentPreview label={p.label} filePath={p.filePath} mimeType={p.mimeType} />
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {viewerModal && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/80 backdrop-blur-sm flex items-center justify-center p-2 sm:p-4 print:hidden"
          onClick={(e) => {
            if (e.target === e.currentTarget) handleCloseViewerModal();
          }}
        >
          <div className="bg-white rounded-2xl shadow-2xl flex flex-col w-full max-w-5xl h-[92vh] border border-slate-200 overflow-hidden animate-in fade-in duration-150">
            {/* Header Toolbar */}
            <div className="px-5 py-3 border-b border-slate-200 bg-slate-50 flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="p-1.5 rounded-lg bg-orange-100 text-orange-700 shrink-0">
                  <FileText className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h2 className="text-sm font-bold text-slate-800 truncate">{viewerModal.title}</h2>
                  <span className="text-[11px] font-mono text-slate-500 truncate block">{viewerModal.filename}</span>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleTriggerViewerPrint}
                  className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold shadow-sm transition"
                  title="Print document (browser print dialog)"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const a = document.createElement("a");
                    a.style.display = "none";
                    a.href = viewerModal.url;
                    a.download = viewerModal.filename;
                    a.rel = "noopener";
                    document.body.appendChild(a);
                    a.click();
                    window.setTimeout(() => {
                      if (a.parentNode) a.parentNode.removeChild(a);
                    }, 2000);
                  }}
                  className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-orange-600 hover:bg-orange-700 text-white text-xs font-bold shadow-sm transition"
                  title="Download PDF"
                >
                  <FileDown className="w-3.5 h-3.5" />
                  <span>Download PDF</span>
                </button>
                <button
                  type="button"
                  onClick={handleCloseViewerModal}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition ml-1"
                  title="Close preview (Esc)"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* Embedded PDF Viewer */}
            <div className="flex-1 w-full bg-slate-100 relative overflow-hidden flex flex-col">
              <object
                data={viewerModal.url}
                type="application/pdf"
                className="w-full flex-1 border-0"
              >
                <iframe
                  id="packet-preview-embed-frame"
                  src={viewerModal.url}
                  title={viewerModal.title}
                  className="w-full h-full border-0"
                />
                <div className="p-8 text-center text-slate-600 text-sm">
                  <p className="mb-2">Preview is not directly supported in this browser frame.</p>
                  <button
                    onClick={() => {
                      const a = document.createElement("a");
                      a.href = viewerModal.url;
                      a.download = viewerModal.filename;
                      a.rel = "noopener";
                      document.body.appendChild(a);
                      a.click();
                      window.setTimeout(() => {
                        if (a.parentNode) a.parentNode.removeChild(a);
                      }, 2000);
                    }}
                    className="text-orange-600 font-bold underline"
                  >
                    Click to download {viewerModal.filename}
                  </button>
                </div>
              </object>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

const InvoicePacketDocument: React.FC<{ packet: PacketData; sellerProfile: any; assetToken?: string | null }> = ({ packet, sellerProfile, assetToken }) => <InvoiceDocument invoice={packet.invoice} estimate={packet.estimate} client={packet.client} sellerProfile={sellerProfile} assetToken={assetToken} products={packet.products || []} stores={packet.stores || []} />;

// Estimate page (inside a packet) — same A4 template, "Estimate" labeling.
const EstimatePacketPage: React.FC<{ packet: PacketData; sellerProfile: any; assetToken?: string | null }> = ({ packet, sellerProfile, assetToken }) => {
  const est = packet.estimate;
  if (!est) return <div className="text-center text-slate-500 text-sm">No estimate linked.</div>;
  return (
    <EstimateDocument
      estimate={est}
      items={packet.estimateItems || []}
      stores={packet.stores || []}
      clients={packet.clients || (packet.client ? [packet.client] : [])}
      products={packet.products || []}
      sellerProfile={sellerProfile}
      assetToken={assetToken}
    />
  );
};

const DocumentPreview: React.FC<{ label: string; filePath?: string | null; mimeType?: string | null }> = ({ label, filePath, mimeType }) => {
  if (!filePath) return <div className="text-center text-slate-500 text-sm p-4 border border-dashed border-slate-200 rounded">{label}: Document not found</div>;
  let pathname = filePath;
  try { pathname = decodeURIComponent(new URL(filePath).pathname); } catch { /* storage key */ }
  const isImage = Boolean(mimeType?.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(pathname));
  const isPdf = Boolean(mimeType === "application/pdf" || /\.pdf$/i.test(pathname));
  return (
    <div className="text-center">
      <p className="text-xs font-semibold uppercase text-slate-500 mb-2 print:hidden">{label}</p>
      {isImage ? (
        <SafeImage src={filePath} alt={label} className="document-image max-h-[80vh] max-w-full object-contain mx-auto border border-slate-200 rounded" />
      ) : isPdf ? (
        <iframe
          src={filePath}
          title={label}
          className="w-full border border-slate-200 rounded doc-preview-frame"
          style={{ height: "80vh" }}
        />
      ) : (
        <button
          type="button"
          onClick={() => {
            if (filePath) {
              openExecutionDocument(filePath).catch(err => alert(err?.message || "Could not open document"));
            }
          }}
          className="text-sm text-blue-600 underline font-semibold hover:text-blue-800"
        >
          Open {filePath.split("/").pop()}
        </button>
      )}
    </div>
  );
};

export default InvoicePacketPage;
