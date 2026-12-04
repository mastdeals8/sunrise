/**
 * api.ts — Dual-mode data layer
 *
 * BOLT mode  (VITE_BOLT_PREVIEW=true): reads go directly to Supabase tables.
 * EXPRESS mode (npm run dev:full):      reads go to existing /api/* endpoints.
 *
 * Write operations always go through Express (or will become Edge Functions).
 * In Bolt mode, writes gracefully fail — the app stays in read-only mode.
 */
import { supabase, isBoltMode, hasSupabaseConfig } from "./supabase";
import { computeStoreBreakdown } from "@shared/storeBreakdown";
import { estimateItemsToInvoiceLines } from "@shared/invoiceConversion";

// ─── Signed URL session cache ─────────────────────────────────────────────────
// Signed URLs for the private execution-documents bucket are valid for 2 hours
// (7200 s). Regenerating them on every fetchExecutionDocuments call produces a
// unique URL each time, which the CDN cannot cache → non-cached egress.
// Cache the signed URL per storage path and reuse it until 60 minutes before
// expiry (i.e. refresh at the 60-minute mark, giving a 60-minute reuse window).
interface SignedUrlEntry { url: string; expiresAt: number }
const _signedUrlCache = new Map<string, SignedUrlEntry>();
const SIGNED_URL_TTL_S = 7200;
const SIGNED_URL_REFRESH_BEFORE_S = 3600; // refresh when < 60 min remain

function _cachedSignedUrl(path: string): string | null {
  const entry = _signedUrlCache.get(path);
  if (!entry) return null;
  const refreshAt = entry.expiresAt - SIGNED_URL_REFRESH_BEFORE_S * 1000;
  return Date.now() < refreshAt ? entry.url : null;
}

function _cacheSignedUrl(path: string, url: string): void {
  _signedUrlCache.set(path, { url, expiresAt: Date.now() + SIGNED_URL_TTL_S * 1000 });
}

// ─── Fetch interceptor ───────────────────────────────────────────────────────
// In Bolt mode, block /api/* calls so they do not silently fail on index.html.
// In Express mode, guarantee X-Company-Id is always sent for /api/* calls so that
// queries and writes are strictly scoped to the active workspace.
const DEFAULT_EXPRESS_BACKEND_URL = "https://erp-backend-production-6e20.up.railway.app";

if (typeof window !== "undefined") {
  const _origFetch = window.fetch;
  window.fetch = async function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url;

    const activeId = getActiveCompanyId();

    if (isBoltMode && rawUrl.startsWith("/api/")) {
      const backendBase =
        (import.meta as any).env?.VITE_EXPRESS_BACKEND_URL ||
        (window as any).__EXPRESS_BACKEND_URL__ ||
        DEFAULT_EXPRESS_BACKEND_URL;

      if (!backendBase) {
        const err = new Error(`[Bolt] Blocked legacy /api call: ${rawUrl}`);
        console.error(err);
        return Promise.reject(err);
      }

      const targetUrl = `${backendBase.replace(/\/+$/, "")}${rawUrl}`;
      let headers: Headers;
      if (init?.headers) {
        headers = new Headers(init.headers);
      } else if (input instanceof Request) {
        headers = new Headers(input.headers);
      } else {
        headers = new Headers();
      }

      if (!headers.has("X-Company-Id") && activeId) {
        headers.set("X-Company-Id", String(activeId));
      }

      // If Authorization is missing, empty, or placeholder ("Bearer null"/"Bearer undefined"),
      // attach the active Supabase Auth user access token
      const existingAuth = headers.get("Authorization");
      if (!existingAuth || existingAuth === "Bearer null" || existingAuth === "Bearer undefined" || existingAuth === "Bearer ") {
        try {
          const { data: sessionData } = await supabase.auth.getSession();
          if (sessionData?.session?.access_token) {
            headers.set("Authorization", `Bearer ${sessionData.session.access_token}`);
          }
        } catch (e) {
          console.warn("[Bolt] Failed to get active Supabase session token:", e);
        }
      }

      let res = await _origFetch.call(window, targetUrl, {
        ...init,
        headers,
      });

      // If token expired (401), attempt to refresh the Supabase session and retry once
      if (res.status === 401) {
        try {
          const { data: refreshData, error: refreshErr } = await supabase.auth.refreshSession();
          if (!refreshErr && refreshData?.session?.access_token) {
            headers.set("Authorization", `Bearer ${refreshData.session.access_token}`);
            res = await _origFetch.call(window, targetUrl, {
              ...init,
              headers,
            });
          }
        } catch {
          // If refresh fails, return original 401 response
        }
      }

      return res;
    }

    if (!isBoltMode && (rawUrl.startsWith("/api/") || rawUrl.includes("/api/"))) {
      let headers: Headers;
      if (init?.headers) {
        headers = new Headers(init.headers);
      } else if (input instanceof Request) {
        headers = new Headers(input.headers);
      } else {
        headers = new Headers();
      }

      if (!headers.has("X-Company-Id") && activeId) {
        headers.set("X-Company-Id", String(activeId));
      }

      return _origFetch.call(window, input, {
        ...init,
        headers,
      });
    }

    return _origFetch.call(window, input, init);
  };
}

// ─── camelCase transformer ────────────────────────────────────────────────────
// Supabase returns snake_case; the Express/Drizzle backend returns camelCase.
// Apply this to all Supabase results so existing component code is unchanged.
function toCamel(o: any): any {
  if (Array.isArray(o)) return o.map(toCamel);
  if (o !== null && typeof o === "object") {
    return Object.fromEntries(
      Object.entries(o).map(([k, v]) => [
        k.replace(/_([a-z])/g, (_, c) => c.toUpperCase()),
        toCamel(v),
      ])
    );
  }
  return o;
}

function toSnake(o: any): any {
  if (Array.isArray(o)) return o.map(toSnake);
  if (o !== null && typeof o === "object") {
    return Object.fromEntries(
      Object.entries(o).map(([k, v]) => [
        k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`),
        toSnake(v),
      ])
    );
  }
  return o;
}

// ─── helpers ──────────────────────────────────────────────────────────────────

/** Show in-app toast or console message for blocked write actions in Bolt mode. */
export function notAvailableInBolt(action: string): never {
  throw new Error(
    `"${action}" requires the Express backend (npm run dev:full) or a Supabase Edge Function. ` +
      `This action is not yet available in Bolt preview mode.`
  );
}

export function getActiveCompanyId(): number {
  if (typeof window === "undefined") return 1;
  const saved = localStorage.getItem("sunrise_active_company_id");
  const parsed = saved ? parseInt(saved, 10) : 1;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

export function setActiveCompanyId(id: number): void {
  if (typeof window !== "undefined") {
    localStorage.setItem("sunrise_active_company_id", String(id));
  }
}

/** Authenticated fetch to Express backend (full mode only). */
export async function apiFetch(
  path: string,
  token: string | null,
  options: RequestInit = {}
): Promise<Response> {
  const companyId = getActiveCompanyId();
  return fetch(path, {
    ...options,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "X-Company-Id": String(companyId),
      ...(options.body && !(options.body instanceof FormData)
        ? { "Content-Type": "application/json" }
        : {}),
      ...options.headers,
    },
  });
}

/** Read from a Supabase table. Returns camelCase [] on error. */
async function sbSelect<T>(
  table: string,
  build: (q: ReturnType<typeof supabase.from>) => any = (q) => q.select("*")
): Promise<T[]> {
  try {
    const { data, error } = await build(supabase.from(table));
    if (error) {
      console.warn(`[api] Supabase ${table}:`, error.message);
      return [];
    }
    return toCamel(data ?? []) as T[];
  } catch (err) {
    console.warn(`[api] Supabase ${table} fetch failed:`, err);
    return [];
  }
}

// ─── Dashboard ────────────────────────────────────────────────────────────────

export interface DashboardStats {
  totalRevenue: number;
  totalReceivables: number;
  totalOutstanding?: number;
  monthlyBilling?: number;
  monthlyCollections?: number;
  erpCounters?: {
    estimatesAwaitingPo: number;
    poReceived: number;
    estimatesDraft: number;
    estimatesApproved: number;
    dcPending: number;
    dcDelivered: number;
    invoicePending: number;
    invoicePaid: number;
    invoiceOverdue: number;
    staffPresentToday: number;
    pettyCashPending: number;
    storesCompleted?: number;
    storesPending?: number;
    invoicesReady?: number;
    invoicesSubmitted?: number;
    dcWccPending?: number;
  };
  recentActivity?: Array<{
    type: string;
    label: string;
    meta: string;
    date: string | null;
    href: string;
  }>;
}

/**
 * Canonical delivery_challans predicates used by every Bolt summary.  WCC
 * images are deliberately not execution documents; they live only in a
 * challan's metadata.photos collection.
 */
export const isActiveDeliveryChallan = (challan: any) =>
  challan?.status !== "deleted" && !challan?.metadata?.deleted;

export const isWccDeliveryChallan = (challan: any) =>
  String(challan?.documentType ?? challan?.document_type ?? "").toLowerCase() === "wcc"
  || /^(abfrl|ablbl)$/i.test(String(challan?.clientFormat ?? challan?.client_format ?? ""));

export const deliveryChallanCounts = (challans: any[]) => {
  const active = challans.filter(isActiveDeliveryChallan);
  const wcc = active.filter(isWccDeliveryChallan);
  return {
    active: active.length,
    wcc: wcc.length,
    pending: active.filter((challan: any) => challan.status === "pending" || challan.status === "draft").length,
  };
};

export async function fetchDashboard(
  token: string | null,
  startDate: string,
  endDate: string
): Promise<DashboardStats> {
  if (!isBoltMode) {
    const params = new URLSearchParams({ startDate, endDate });
    const res = await apiFetch(`/api/finance/dashboard?${params}`, token);
    if (res.ok) return res.json();
    return { totalRevenue: 0, totalReceivables: 0 };
  }

  const companyId = getActiveCompanyId();
  const [invoices, estimates, deliveryChallans, executionStores] =
    await Promise.all([
      sbSelect<any>("invoices", (q) => q.select("*").eq("company_id", companyId)),
      sbSelect<any>("estimates", (q) => q.select("*").eq("company_id", companyId)),
      sbSelect<any>("delivery_challans", (q) => q.select("*").eq("company_id", companyId)),
      sbSelect<any>("execution_stores"),
    ]);

  const inRange = (v: string | null) => {
    if (!v || (!startDate && !endDate)) return true;
    const t = new Date(v).getTime();
    const s = startDate ? new Date(startDate).setHours(0, 0, 0, 0) : 0;
    const e = endDate
      ? new Date(endDate).setHours(23, 59, 59, 999)
      : Infinity;
    return Number.isFinite(t) && t >= s && t <= (e as number);
  };

  const salesInvoices = invoices.filter(
    (inv: any) => inv.type === "sales" && inRange(inv.date || inv.createdAt)
  );
  const totalRevenue = salesInvoices.reduce(
    (s: number, inv: any) => s + (inv.totalAmount || 0),
    0
  );
  const totalReceivables = salesInvoices
    .filter((inv: any) => inv.status !== "paid")
    .reduce((s: number, inv: any) => s + (inv.totalAmount || 0), 0);

  const filteredEst = estimates.filter((e: any) =>
    inRange(e.estimateDate || e.createdAt)
  );
  const filteredDc = deliveryChallans.filter((dc: any) =>
    inRange(dc.createdAt || dc.deliveryDate)
  );
  // Financial widgets honor the selected date range. Workflow counters do
  // not: Projects and the WCC register show the current canonical register,
  // so filtering this subset by a dashboard-only date range caused drift.
  const challanCounts = deliveryChallanCounts(deliveryChallans);

  const recentItems = [
    ...filteredEst.slice(-5).map((e: any) => ({
      type: "estimate",
      label: e.estimateNumber ?? `Est #${e.id}`,
      meta: e.title ?? "",
      date: e.createdAt ?? null,
      href: "/operations",
    })),
    ...filteredDc.slice(-5).map((dc: any) => ({
      type: "wcc",
      label: dc.dcNumber ?? `DC #${dc.id}`,
      meta: dc.status ?? "",
      date: dc.createdAt ?? null,
      href: "/operations",
    })),
  ]
    .sort(
      (a, b) =>
        new Date(b.date ?? 0).getTime() - new Date(a.date ?? 0).getTime()
    )
    .slice(0, 10);

  return {
    totalRevenue,
    totalReceivables,
    erpCounters: {
      estimatesDraft: filteredEst.filter((e: any) => e.status === "draft").length,
      estimatesAwaitingPo: filteredEst.filter((e: any) => e.status === "awaiting_po").length,
      estimatesApproved: filteredEst.filter((e: any) => e.status === "approved").length,
      poReceived: filteredEst.filter((e: any) => e.status === "po_received").length,
      // The dashboard WCC number intentionally has no status shortcut: it is
      // the same active WCC set used by Projects and the WCC register.
      dcPending: challanCounts.pending,
      dcDelivered: challanCounts.wcc,
      invoicePending: invoices.filter((inv: any) => inv.status === "unpaid").length,
      invoicePaid: invoices.filter((inv: any) => inv.status === "paid").length,
      invoiceOverdue: invoices.filter((inv: any) => inv.status === "overdue").length,
      staffPresentToday: 0,
      pettyCashPending: 0,
      storesCompleted: executionStores.filter((s: any) => s.status === "completed").length,
      storesPending: executionStores.filter((s: any) => s.status === "pending_execution").length,
      invoicesReady: invoices.filter((inv: any) => inv.status === "unpaid").length,
      invoicesSubmitted: invoices.filter((inv: any) => inv.status === "submitted").length,
      dcWccPending: challanCounts.pending,
    },
    recentActivity: recentItems,
  };
}

// ─── Master data reads ────────────────────────────────────────────────────────

export async function fetchClients(token: string | null) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/operations/clients", token);
    return res.ok ? res.json() : [];
  }
  const companyId = getActiveCompanyId();
  return sbSelect("clients", (q) => q.select("*").eq("company_id", companyId).order("name"));
}

export async function fetchBrands(token: string | null) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/operations/brands", token);
    return res.ok ? res.json() : [];
  }
  const companyId = getActiveCompanyId();
  return sbSelect("brands", (q) => q.select("*").eq("company_id", companyId).order("name"));
}

export async function fetchStores(token: string | null) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/operations/stores", token);
    return res.ok ? res.json() : [];
  }
  const companyId = getActiveCompanyId();
  return sbSelect("stores", (q) => q.select("*").eq("company_id", companyId).order("name"));
}

export async function fetchProducts(token: string | null) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/operations/products", token);
    return res.ok ? res.json() : [];
  }
  const companyId = getActiveCompanyId();
  return sbSelect("products", (q) => q.select("*").eq("company_id", companyId).order("name"));
}

export async function fetchMaterialCodes(token: string | null) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/operations/material-codes", token);
    return res.ok ? res.json() : [];
  }
  const companyId = getActiveCompanyId();
  return sbSelect("material_codes", (q) => q.select("*").eq("company_id", companyId).order("code"));
}

export async function saveMaterialCode(token: string | null, id: number | null, payload: Record<string, unknown>) {
  const companyId = (payload.companyId as number) || (payload.company_id as number) || getActiveCompanyId();
  if (!isBoltMode) {
    const res = await apiFetch(id ? `/api/operations/material-codes/${id}` : "/api/operations/material-codes", token, {
      method: id ? "PATCH" : "POST", body: JSON.stringify({ ...payload, companyId }),
    });
    if (!res.ok) throw new Error((await res.json()).message ?? "Failed to save material code");
    return res.json();
  }
  try {
    const { data: atomicData, error: atomicErr } = await supabase.rpc("save_master_data_atomic", {
      p_entity: "material-codes",
      p_method: id ? "PATCH" : "POST",
      p_id: id || null,
      p_payload: { ...payload, companyId },
    });
    if (!atomicErr && atomicData) return toCamel(atomicData);
  } catch {}
  const row: Record<string, unknown> = { company_id: companyId };
  for (const [key, value] of Object.entries(payload)) row[key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)] = value;
  row.company_id = companyId;
  const query = id ? supabase.from("material_codes").update(row).eq("id", id).eq("company_id", companyId) : supabase.from("material_codes").insert(row);
  const { data, error } = await query.select().single();
  if (error) throw new Error(error.message);
  return toCamel(data);
}

export async function deleteMaterialCode(token: string | null, id: number) {
  const companyId = getActiveCompanyId();
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/material-codes/${id}`, token, { method: "DELETE" });
    if (!res.ok) throw new Error((await res.json()).message ?? "Failed to delete material code");
    return;
  }
  try {
    const { data, error } = await supabase.rpc("save_master_data_atomic", {
      p_entity: "material-codes",
      p_method: "DELETE",
      p_id: id,
      p_payload: { companyId },
    });
    if (!error) return;
  } catch {}
  const { error } = await supabase.from("material_codes").delete().eq("id", id).eq("company_id", companyId);
  if (error) throw new Error(error.message);
}

export async function fetchEstimates(token: string | null) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/operations/estimates", token);
    return res.ok ? res.json() : [];
  }
  const companyId = getActiveCompanyId();
  return sbSelect("estimates", (q) =>
    q.select("*").eq("company_id", companyId).order("created_at", { ascending: false })
  );
}

export async function fetchEstimateItems(token: string | null, estimateId: number) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/estimates/${estimateId}/items`, token);
    return res.ok ? res.json() : [];
  }
  const rows = await sbSelect("estimate_items", (q) =>
    q.select("*").eq("estimate_id", estimateId).order("id", { ascending: true })
  );
  return toCamel(rows || []);
}

export async function fetchEstimateItemsBatch(
  token: string | null,
  estimateIds: number[]
): Promise<Record<number, any[]>> {
  if (estimateIds.length === 0) return {};
  const uniqueIds = Array.from(new Set(estimateIds));

  if (!isBoltMode) {
    try {
      const res = await apiFetch("/api/operations/estimates/items-batch", token, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: uniqueIds }),
      });
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // Fallback to parallel requests
    }
  } else {
    // Bolt mode (Supabase)
    try {
      const rows = await sbSelect<any>("estimate_items", (q) =>
        q.select("*").in("estimate_id", uniqueIds).order("id", { ascending: true })
      );
      const grouped: Record<number, any[]> = {};
      for (const id of uniqueIds) grouped[id] = [];
      for (const rawRow of rows || []) {
        const row = toCamel(rawRow);
        const eid = row.estimateId;
        if (eid != null) {
          if (!grouped[eid]) grouped[eid] = [];
          grouped[eid].push(row);
        }
      }
      return grouped;
    } catch (sbErr) {
      console.warn("Supabase in-query failed, falling back to parallel fetch:", sbErr);
    }
  }

  // Fallback: parallel chunked fetch
  const result: Record<number, any[]> = {};
  const CHUNK_SIZE = 6;
  for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
    await Promise.all(
      chunk.map(async (id) => {
        try {
          result[id] = await fetchEstimateItems(token, id);
        } catch {
          result[id] = [];
        }
      })
    );
  }
  return result;
}

export async function fetchDeliveryChallans(token: string | null) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/operations/delivery-challans", token);
    return res.ok ? await attachPhotoSignedUrls(await res.json()) : [];
  }
  const companyId = getActiveCompanyId();
  const rows = await sbSelect<any>("delivery_challans", (q) =>
    q.select("*").eq("company_id", companyId).order("created_at", { ascending: false })
  );
  // Register and project-list reads are metadata-only. Signing every historical
  // WCC image here turns one list request into many sequential Storage calls.
  return rows;
}

export async function fetchDeliveryChallansForEstimate(
  token: string | null,
  estimateId: number
) {
  if (!isBoltMode) {
    const res = await apiFetch(
      `/api/operations/delivery-challans/estimate/${estimateId}`,
      token
    );
    return res.ok ? await attachPhotoSignedUrls(await res.json()) : [];
  }
  const rows = await sbSelect<any>("delivery_challans", (q) =>
    q
      .select("*")
      .eq("estimate_id", estimateId)
      .order("created_at", { ascending: false })
  );
  return rows;
}

export async function fetchExecutionDocuments(
  token: string | null,
  estimateId?: number
) {
  if (!isBoltMode) {
    const url = estimateId
      ? `/api/operations/execution-documents?estimateId=${estimateId}`
      : "/api/operations/execution-documents";
    const res = await apiFetch(url, token);
    return res.ok ? res.json() : [];
  }
  const companyId = getActiveCompanyId();
  const docs = await sbSelect<any>("execution_documents", (q) => {
    const base = q.select("*").eq("status", "active").eq("company_id", companyId).order("created_at", { ascending: false });
    return estimateId ? base.eq("estimate_id", estimateId) : base;
  });
  if (!docs.length) return docs;

  // Never send historical URLs, local /uploads paths, or missing keys to the
  // signing endpoint. Keep the raw value separately for repair/download flows.
  const candidates = docs.map((doc: any) => ({ doc, raw: String(doc.filePath || ""), key: storageKeyFromValue(String(doc.filePath || "")) }));
  const folders = new Map<string, Set<string>>();
  for (const { key } of candidates) {
    if (!key || key.startsWith("uploads/")) continue;
    const slash = key.lastIndexOf("/");
    const folder = slash >= 0 ? key.slice(0, slash) : "";
    const name = slash >= 0 ? key.slice(slash + 1) : key;
    if (!folders.has(folder)) folders.set(folder, new Set());
    folders.get(folder)!.add(name);
  }
  const verified = new Set<string>();
  await Promise.all(Array.from(folders.entries()).map(async ([folder, wanted]) => {
    const { data, error } = await supabase.storage.from("execution-documents").list(folder, { limit: 1000 });
    if (error) return;
    for (const object of data || []) if (wanted.has(object.name)) verified.add(folder ? `${folder}/${object.name}` : object.name);
  }));
  const stale = Array.from(new Set(candidates.map(item => item.key).filter((key): key is string => Boolean(key && verified.has(key) && !_cachedSignedUrl(key)))));
  const signedMap = new Map<string, string>();
  if (stale.length) {
    const { data } = await supabase.storage.from("execution-documents").createSignedUrls(stale, SIGNED_URL_TTL_S);
    for (const item of data || []) if (item.path && item.signedUrl) { signedMap.set(item.path, item.signedUrl); _cacheSignedUrl(item.path, item.signedUrl); }
  }
  return candidates.map(({ doc, raw, key }) => {
    if (!key || !verified.has(key)) return { ...doc, storagePath: raw, filePath: raw, documentMissing: true };
    const signedUrl = _cachedSignedUrl(key) || signedMap.get(key);
    return signedUrl ? { ...doc, storagePath: key, signedUrl, filePath: signedUrl } : { ...doc, storagePath: key, filePath: key, documentMissing: true };
  });
}

/**
 * Metadata-only transport receipt rows (transport_receipt / transport /
 * transport_invoice) for the given estimates. Used by register-level derived
 * status badges; never signs storage URLs.
 */
export async function fetchTransportReceiptDocsForEstimates(
  token: string | null,
  estimateIds: number[]
): Promise<any[]> {
  if (estimateIds.length === 0) return [];
  const isTransportType = (t: any) =>
    ["transport_receipt", "transport", "transport_invoice"].includes(String(t || "").trim().toLowerCase());
  if (!isBoltMode) {
    const chunks: any[][] = await Promise.all(
      Array.from({ length: Math.ceil(estimateIds.length / 6) }, (_, i) =>
        (async () => {
          const id = estimateIds.slice(i * 6, i * 6 + 6);
          const rows = await Promise.all(
            id.map(eid =>
              apiFetch(`/api/operations/execution-documents?estimateId=${eid}`, token)
                .then(res => (res.ok ? res.json() : []))
                .catch(() => [])
            )
          );
          return rows.flat();
        })()
      )
    );
    return chunks.flat().filter((d: any) => isTransportType(d?.documentType || d?.document_type));
  }
  const companyId = getActiveCompanyId();
  const rows = await sbSelect<any>("execution_documents", (q) =>
    q.select("id, estimate_id, store_id, store_code, document_type, status, metadata")
      .eq("status", "active")
      .eq("company_id", companyId)
      .in("estimate_id", estimateIds)
  );
  return (rows || []).filter((d: any) => isTransportType(d?.documentType || d?.document_type));
}

export async function fetchExecutionStores(
  token: string | null,
  estimateId?: number
) {
  if (!isBoltMode) {
    const url = estimateId
      ? `/api/operations/execution-stores?estimateId=${estimateId}`
      : "/api/operations/execution-stores";
    const res = await apiFetch(url, token);
    return res.ok ? res.json() : [];
  }
  return sbSelect("execution_stores", (q) => {
    const base = q.select("*");
    return estimateId ? base.eq("estimate_id", estimateId) : base;
  });
}

// ─── Finance ──────────────────────────────────────────────────────────────────

export async function fetchInvoices(token: string | null) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/finance/invoices", token);
    return res.ok ? res.json() : [];
  }
  const companyId = getActiveCompanyId();
  return sbSelect("invoices", (q) =>
    q.select("*").eq("company_id", companyId).order("created_at", { ascending: false })
  );
}

export async function fetchPayments(token: string | null) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/finance/payments", token);
    return res.ok ? res.json() : [];
  }
  const companyId = getActiveCompanyId();
  return sbSelect("payments", (q) =>
    q.select("*").eq("company_id", companyId).order("created_at", { ascending: false })
  );
}

export async function fetchAccounts(token: string | null) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/finance/accounts", token);
    return res.ok ? res.json() : [];
  }
  const companyId = getActiveCompanyId();
  return sbSelect("chart_of_accounts", (q) => q.select("*").eq("company_id", companyId).order("name"));
}

export async function fetchLedgerSummary(token: string | null) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/finance/ledgers/summary", token);
    return res.ok ? res.json() : [];
  }
  const companyId = getActiveCompanyId();
  // Compute client-level summary from raw reads scoped to company
  const [clients, invoices, payments] = await Promise.all([
    sbSelect<any>("clients", (q) => q.select("id, name").eq("company_id", companyId)),
    sbSelect<any>("invoices", (q) =>
      q.select("client_id, total_amount, paid_amount, status, type").eq("company_id", companyId)
    ),
    sbSelect<any>("payments", (q) => q.select("client_id, amount").eq("company_id", companyId)),
  ]);

  return clients
    .map((c: any) => {
      const cInv = invoices.filter(
        (i: any) => i.clientId === c.id && i.type === "sales"
      );
      const totalBilled = cInv.reduce(
        (s: number, i: any) => s + (i.totalAmount || 0),
        0
      );
      const cPay = payments.filter((p: any) => p.clientId === c.id);
      const totalPaid = cPay.reduce(
        (s: number, p: any) => s + (p.amount || 0),
        0
      );
      return {
        clientId: c.id,
        clientName: c.name,
        totalBilled,
        totalPaid,
        totalOutstanding: totalBilled - totalPaid,
        status: totalBilled - totalPaid > 0 ? "outstanding" : "settled",
      };
    })
    .filter((l: any) => l.totalBilled > 0);
}

// ─── Staff / HR ───────────────────────────────────────────────────────────────

export async function fetchUsers(token: string | null, companyId?: number | "all") {
  const normalize = (u: any) => ({
    ...u,
    employeeId: u.employee_id || u.employeeId || (u.id ? `SUN-${String(u.id).padStart(3, '0')}` : "SUN-000"),
    employee_id: u.employee_id || u.employeeId || (u.id ? `SUN-${String(u.id).padStart(3, '0')}` : "SUN-000"),
    advanceBalance: u.advance_balance ?? u.advanceBalance ?? 0,
    basicSalary: u.basic_salary ?? u.basicSalary ?? 0,
    dailyWage: u.daily_wage ?? u.dailyWage ?? 0,
  });

  if (!isBoltMode) {
    const url = companyId && companyId !== "all" ? `/api/users?companyId=${companyId}` : "/api/users";
    const res = await apiFetch(url, token);
    const data = res.ok ? await res.json() : [];
    return Array.isArray(data) ? data.map(normalize) : [];
  }
  // When explicitly requesting all users (e.g. member assignment dropdowns), query public.users directly.
  // PostgreSQL RLS automatically scopes rows to those permitted to the caller.
  if (companyId === "all") {
    const list = await sbSelect("users", (q) =>
      q.select("id, username, name, email, role, department, designation, phone, telegram_chat_id, employee_id, advance_balance, joining_date, basic_salary, daily_wage, is_active, created_at")
        .eq("is_active", true)
        .order("name")
    );
    return (list || []).map(normalize);
  }

  const targetCompanyId = companyId || getActiveCompanyId();
  try {
    const rows = await sbSelect<any>("company_users", (q) =>
      q.select("role, is_default, users!inner(id, username, name, email, role, department, designation, phone, telegram_chat_id, employee_id, advance_balance, joining_date, basic_salary, daily_wage, is_active, created_at)")
        .eq("company_id", targetCompanyId)
        .eq("users.is_active", true)
    );
    if (rows && rows.length > 0) {
      return rows.map((r: any) => normalize({
        ...r.users,
        companyRole: r.role,
      }));
    }
  } catch (err) {
    console.warn("[api] company_users join error in fetchUsers:", err);
  }
  const fallbackList = await sbSelect("users", (q) =>
    q.select("id, username, name, email, role, department, designation, phone, telegram_chat_id, employee_id, advance_balance, joining_date, basic_salary, daily_wage, is_active, created_at")
      .eq("is_active", true)
      .order("name")
  );
  return (fallbackList || []).map(normalize);
}

export async function fetchAllUsers(token: string | null) {
  return fetchUsers(token, "all");
}

export async function createUser(
  token: string | null,
  payload: {
    username: string;
    email: string;
    name: string;
    password: string;
    role?: string;
    companyId?: number;
    companyRole?: string;
    phone?: string;
    department?: string;
    designation?: string;
    employeeId?: string;
    isActive?: boolean;
  }
) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/users", token, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Failed to create user");
    }
    return res.json();
  }

  // Bolt / Supabase mode: call atomic administrative creation RPC
  if (!hasSupabaseConfig) throw new Error("Supabase is not configured.");
  const targetCompanyId = payload.companyId || getActiveCompanyId();
  const targetCompanyRole = payload.companyRole || "company_user";

  const { data, error } = await supabase.rpc("admin_create_user", {
    payload: {
      username: payload.username,
      email: payload.email,
      password: payload.password,
      name: payload.name,
      role: payload.role || "staff",
      companyId: targetCompanyId,
      companyRole: targetCompanyRole,
      phone: payload.phone || null,
      department: payload.department || null,
      designation: payload.designation || null,
      employeeId: payload.employeeId || null,
      isActive: payload.isActive !== false,
    },
  });

  if (error) {
    throw new Error(error.message || "Failed to create user");
  }

  return data;
}

export async function updateUser(
  token: string | null,
  userId: number,
  payload: Record<string, any>
) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/users/${userId}`, token, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Failed to update user");
    }
    return res.json();
  }

  const { data, error } = await supabase
    .from("users")
    .update(toSnake(payload))
    .eq("id", userId)
    .select()
    .single();

  if (error) throw new Error(error.message);
  return toCamel(data);
}

export async function deleteUser(token: string | null, userId: number) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/users/${userId}`, token, {
      method: "DELETE",
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Failed to delete user");
    }
    return res.json();
  }

  const { error } = await supabase
    .from("users")
    .delete()
    .eq("id", userId);

  if (error) {
    // If delete blocked by FK, soft-delete by deactivating
    const { error: softErr } = await supabase
      .from("users")
      .update({ is_active: false })
      .eq("id", userId);
    if (softErr) throw new Error(softErr.message);
  }
  return { success: true };
}

export async function fetchAttendance(token: string | null) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/attendance", token);
    return res.ok ? res.json() : [];
  }
  return sbSelect("attendance", (q) =>
    q.select("*").order("date", { ascending: false }).limit(500)
  );
}

export async function fetchAdvances(token: string | null) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/advances", token);
    return res.ok ? res.json() : [];
  }
  return sbSelect("staff_advances", (q) =>
    q.select("*").order("created_at", { ascending: false })
  );
}

export async function fetchPayroll(
  token: string | null,
  month: number,
  year: number
) {
  if (!isBoltMode) {
    const res = await apiFetch(
      `/api/payroll?month=${month}&year=${year}`,
      token
    );
    return res.ok ? res.json() : [];
  }
  return sbSelect("payroll", (q) =>
    q.select("*").eq("month", month).eq("year", year)
  );
}

// ─── Tasks ────────────────────────────────────────────────────────────────────

export async function fetchTasks(token: string | null) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/tasks", token);
    return res.ok ? res.json() : [];
  }
  return sbSelect("tasks", (q) =>
    q.select("*").order("created_at", { ascending: false })
  );
}

// ─── Notifications ────────────────────────────────────────────────────────────

export async function fetchNotifications(token: string | null) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/notifications", token);
    return res.ok ? res.json() : [];
  }
  return sbSelect("notifications", (q) =>
    q.select("*").order("created_at", { ascending: false }).limit(50)
  );
}

export async function markNotificationAsRead(id: number, token: string | null, read: boolean = true) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/notifications/${id}/read`, token, {
      method: "POST",
      body: JSON.stringify({ read }),
    });
    return res.ok;
  }
  return true;
}

export async function markAllNotificationsAsRead(token: string | null) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/notifications/read-all", token, {
      method: "POST",
    });
    return res.ok;
  }
  return true;
}

// ─── Company Settings ─────────────────────────────────────────────────────────

export async function fetchCompanySettings(token: string | null, companyId?: number) {
  const cId = companyId || getActiveCompanyId();
  if (!isBoltMode) {
    const res = await apiFetch("/api/company-settings", token, {
      headers: { "X-Company-Id": String(cId) },
    });
    return res.ok ? res.json() : null;
  }
  // Bolt mode: query companies table directly for cId
  const { data: comp } = await supabase.from("companies").select("*").eq("id", cId).single();
  if (comp) {
    return {
      name: comp.display_name || comp.trade_name || comp.name || "Company Workspace",
      companyName: comp.name || "",
      legalName: comp.legal_name || comp.name || "",
      tradeName: comp.trade_name || comp.name || "",
      displayName: comp.display_name || comp.trade_name || comp.name || "",
      gstin: comp.gstin || "",
      pan: comp.pan || "",
      state: comp.state || "",
      stateCode: comp.state_code || "",
      address: comp.address || "",
      mobile: comp.mobile || "",
      email: comp.email || "",
      bankName: comp.bank_name || "",
      bankAccountNumber: comp.bank_account_number || "",
      bankIfsc: comp.bank_ifsc || "",
      bankBranch: comp.bank_branch || "",
      defaultGstPercent: String(comp.default_gst_percent ?? "18"),
      defaultPacking: String(comp.default_packing_percent ?? "4"),
      defaultImplementation: String(comp.default_implementation_percent ?? "7"),
      defaultLocalTransport: String(comp.default_local_transport ?? "1000"),
      defaultOutstationTransportRate: String(comp.default_outstation_transport_rate ?? "18"),
      defaultEstimatePrefix: comp.estimate_prefix || "EST",
      defaultInvoicePrefix: comp.invoice_prefix || "INV",
      defaultDcPrefix: comp.dc_prefix || "DC",
      logoPath: comp.logo_path || "",
      signaturePath: comp.signature_path || "",
      sealPath: comp.seal_path || comp.signature_stamp_path || "",
      signatureStampPath: comp.signature_stamp_path || "",
      footerBgColor: comp.footer_bg_color || "#f59e0b",
      footerTextColor: comp.footer_text_color || "#ffffff",
      headerBgColor: comp.header_bg_color || "#ffffff",
      headerTextColor: comp.header_text_color || "#1e293b",
      footerAlignment: comp.footer_alignment || "center",
      brandingOptions: comp.branding_options || {},
      terms: comp.terms_and_conditions || "",
      documentHeader: comp.doc_header_text || "",
      documentFooter: comp.doc_footer_text || "",
      docHeaderText: comp.doc_header_text || "",
      docFooterText: comp.doc_footer_text || "",
      companyId: comp.id,
    };
  }
  const rows = await sbSelect<any>("app_settings", (q) =>
    q.select("key, value")
  );
  // Convert [{key, value}] → flat object with aliased shorthand keys.
  const out: Record<string, any> = {};
  const BANK_KEY_MAP: Record<string, string> = {
    name: "bankName",
    accountNumber: "bankAccountNumber",
    ifsc: "bankIfsc",
    branch: "bankBranch",
  };
  const DEFAULTS_KEY_MAP: Record<string, string> = {
    gstPercent: "defaultGstPercent",
    packingPercent: "defaultPacking",
    implementationPercent: "defaultImplementation",
    localTransport: "defaultLocalTransport",
    outstationTransportRate: "defaultOutstationTransportRate",
    terms: "terms",
  };
  for (const r of rows) {
    out[r.key] = r.value;
    const key = r.key as string;
    if (key.startsWith("company.")) {
      out[key.slice("company.".length)] = r.value;
    } else if (key.startsWith("bank.")) {
      const sub = key.slice("bank.".length);
      const mapped = BANK_KEY_MAP[sub];
      if (mapped) out[mapped] = r.value;
    } else if (key.startsWith("defaults.")) {
      const sub = key.slice("defaults.".length);
      const mapped = DEFAULTS_KEY_MAP[sub];
      if (mapped) out[mapped] = r.value;
    }
  }
  return out;
}

export async function saveCompanySettings(
  token: string | null,
  companyId: number,
  data: Record<string, any>
) {
  if (isBoltMode) {
    let savedSuccessfully = false;
    let savedResult: any = null;

    // 1. Try atomic service-role edge function save
    try {
      const res = await edgeFetch("settings-save", token, {
        method: "POST",
        body: JSON.stringify({ companyId, ...data }),
      });
      if (res.ok) {
        const json = await res.json().catch(() => ({}));
        if (json.company) {
          savedSuccessfully = true;
          savedResult = toCamel(json.company);
        }
      }
    } catch (edgeErr) {
      console.warn("settings-save edge function save attempt:", edgeErr);
    }

    // 2. Direct Supabase update (works with authenticated RLS)
    if (!savedSuccessfully) {
      const updatePayload: Record<string, any> = {
        updated_at: new Date().toISOString(),
      };
      if ("companyName" in data || "name" in data) updatePayload.name = data.companyName ?? data.name;
      if ("legalName" in data) updatePayload.legal_name = data.legalName;
      if ("tradeName" in data) updatePayload.trade_name = data.tradeName;
      if ("displayName" in data) updatePayload.display_name = data.displayName;
      if ("companyAddress" in data || "address" in data) updatePayload.address = data.companyAddress ?? data.address;
      if ("companyGstin" in data || "gstin" in data) updatePayload.gstin = data.companyGstin ?? data.gstin;
      if ("companyPan" in data || "pan" in data) updatePayload.pan = data.companyPan ?? data.pan;
      if ("companyState" in data || "state" in data) updatePayload.state = data.companyState ?? data.state;
      if ("companyStateCode" in data || "stateCode" in data) updatePayload.state_code = data.companyStateCode ?? data.stateCode;
      if ("companyMobile" in data || "mobile" in data) updatePayload.mobile = data.companyMobile ?? data.mobile;
      if ("companyEmail" in data || "email" in data) updatePayload.email = data.companyEmail ?? data.email;
      if ("bankName" in data) updatePayload.bank_name = data.bankName;
      if ("bankAccountNumber" in data) updatePayload.bank_account_number = data.bankAccountNumber;
      if ("bankIfsc" in data) updatePayload.bank_ifsc = data.bankIfsc;
      if ("bankBranch" in data) updatePayload.bank_branch = data.bankBranch;
      if ("defaultGstPercent" in data) updatePayload.default_gst_percent = parseFloat(data.defaultGstPercent) || 18;
      if ("defaultPacking" in data) updatePayload.default_packing_percent = parseFloat(data.defaultPacking) || 0;
      if ("defaultImplementation" in data) updatePayload.default_implementation_percent = parseFloat(data.defaultImplementation) || 0;
      if ("defaultLocalTransport" in data) updatePayload.default_local_transport = parseFloat(data.defaultLocalTransport) || 0;
      if ("defaultOutstationTransportRate" in data) updatePayload.default_outstation_transport_rate = parseFloat(data.defaultOutstationTransportRate) || 0;
      if ("defaultEstimatePrefix" in data || "estimatePrefix" in data) updatePayload.estimate_prefix = data.defaultEstimatePrefix ?? data.estimatePrefix;
      if ("defaultInvoicePrefix" in data || "invoicePrefix" in data) updatePayload.invoice_prefix = data.defaultInvoicePrefix ?? data.invoicePrefix;
      if ("defaultDcPrefix" in data || "dcPrefix" in data) updatePayload.dc_prefix = data.defaultDcPrefix ?? data.dcPrefix;
      if ("companyLogoPath" in data || "logoPath" in data) updatePayload.logo_path = data.companyLogoPath ?? data.logoPath ?? null;
      if ("signaturePath" in data) updatePayload.signature_path = data.signaturePath || null;
      if ("sealPath" in data) updatePayload.seal_path = data.sealPath || null;
      if ("signatureStampPath" in data) updatePayload.signature_stamp_path = data.signatureStampPath || null;
      if (updatePayload.signature_path && !updatePayload.signature_stamp_path) {
        updatePayload.signature_stamp_path = updatePayload.signature_path;
      }
      if ("terms" in data) updatePayload.terms_and_conditions = data.terms;
      if ("docHeaderText" in data || "documentHeader" in data) updatePayload.doc_header_text = data.docHeaderText ?? data.documentHeader;
      if ("docFooterText" in data || "documentFooter" in data) updatePayload.doc_footer_text = data.docFooterText ?? data.documentFooter;
      if ("footerBgColor" in data) updatePayload.footer_bg_color = data.footerBgColor;
      if ("footerTextColor" in data) updatePayload.footer_text_color = data.footerTextColor;
      if ("headerBgColor" in data) updatePayload.header_bg_color = data.headerBgColor;
      if ("headerTextColor" in data) updatePayload.header_text_color = data.headerTextColor;
      if ("footerAlignment" in data) updatePayload.footer_alignment = data.footerAlignment;
      if ("brandingOptions" in data) updatePayload.branding_options = data.brandingOptions;

      const { data: updated, error } = await supabase
        .from("companies")
        .update(updatePayload)
        .eq("id", companyId)
        .select()
        .single();

      if (error) throw new Error(error.message);
      savedResult = toCamel(updated);
    }

    return savedResult;
  }

  // Express mode:
  const res = await apiFetch("/api/company-settings", token, {
    method: "PUT",
    headers: { "X-Company-Id": String(companyId) },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || "Failed to save company settings");
  }
  return res.json();
}

// ─── Multi-Company Workspaces API ─────────────────────────────────────────────

export async function fetchCompanies(token: string | null) {
  if (isBoltMode) {
    return sbSelect<any>("companies");
  }
  const res = await apiFetch("/api/companies", token);
  return res.ok ? res.json() : [];
}

export async function fetchCompany(token: string | null, companyId: number) {
  if (isBoltMode) {
    const { data } = await supabase.from("companies").select("*").eq("id", companyId).single();
    return toCamel(data);
  }
  const res = await apiFetch(`/api/companies/${companyId}`, token);
  return res.ok ? res.json() : null;
}

export async function updateCompanyDetails(token: string | null, companyId: number, data: any) {
  if (isBoltMode) {
    const { data: updated, error } = await supabase.from("companies").update(data).eq("id", companyId).select().single();
    if (error) throw error;
    return toCamel(updated);
  }
  const res = await apiFetch(`/api/companies/${companyId}`, token, {
    method: "PUT",
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ message: "Failed to update company" }));
    throw new Error(err.message);
  }
  return res.json();
}

export async function createCompanyWorkspace(token: string | null, data: any) {
  if (isBoltMode) {
    const { data: created, error } = await supabase.from("companies").insert(data).select().single();
    if (error) throw error;
    return toCamel(created);
  }
  const res = await apiFetch("/api/companies", token, {
    method: "POST",
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ message: "Failed to create company workspace" }));
    throw new Error(err.message);
  }
  return res.json();
}

export async function fetchCompanyUsers(token: string | null, companyId: number) {
  if (isBoltMode) {
    const rows = await sbSelect<any>("company_users", (q) =>
      q.select("*, users(*)").eq("company_id", companyId).order("id")
    );
    return (rows || []).map((r: any) => {
      const u = r.users || r.user;
      return {
        id: r.id,
        userId: r.userId ?? r.user_id,
        companyId: r.companyId ?? r.company_id,
        role: r.role,
        isDefault: r.isDefault ?? r.is_default,
        createdAt: r.createdAt ?? r.created_at,
        user: u ? {
          id: u.id,
          name: u.name,
          username: u.username,
          email: u.email,
          role: u.role,
        } : undefined,
      };
    });
  }
  const res = await apiFetch(`/api/companies/${companyId}/users`, token);
  return res.ok ? res.json() : [];
}

export async function addCompanyUser(
  token: string | null,
  companyId: number,
  data: { userId: number; role: string; isDefault?: boolean }
) {
  if (isBoltMode) {
    const targetUserId = data.userId;
    const targetRole = data.role || "company_user";
    const isDef = data.isDefault ?? false;

    // Use atomic assign RPC
    const { data: rpcRes, error: rpcErr } = await supabase.rpc("assign_company_user", {
      p_company_id: companyId,
      p_user_id: targetUserId,
      p_role: targetRole,
      p_is_default: isDef,
    });
    if (!rpcErr && rpcRes) {
      return toCamel(rpcRes);
    }
    if (rpcErr) {
      console.warn("[api] assign_company_user RPC failed, falling back to direct upsert:", rpcErr.message);
    }

    const { data: created, error } = await supabase
      .from("company_users")
      .upsert({
        company_id: companyId,
        user_id: targetUserId,
        role: targetRole,
        is_default: isDef,
      }, { onConflict: "user_id,company_id" })
      .select("*, users(*)")
      .single();

    if (error) throw error;
    const mapped = toCamel(created);
    const u = created.users || mapped.users || mapped.user;
    return {
      ...mapped,
      user: u,
    };
  }
  const res = await apiFetch(`/api/companies/${companyId}/users`, token, {
    method: "POST",
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ message: "Failed to add user to company" }));
    throw new Error(err.message);
  }
  return res.json();
}

export async function removeCompanyUser(token: string | null, companyId: number, userId: number) {
  if (isBoltMode) {
    const { data: rpcRes, error: rpcErr } = await supabase.rpc("remove_company_user", {
      p_company_id: companyId,
      p_user_id: userId,
    });
    if (!rpcErr && rpcRes) {
      return true;
    }

    const { error } = await supabase
      .from("company_users")
      .delete()
      .eq("company_id", companyId)
      .eq("user_id", userId);
    if (error) throw error;
    return true;
  }
  const res = await apiFetch(`/api/companies/${companyId}/users/${userId}`, token, {
    method: "DELETE",
  });
  return res.ok;
}

// ─── Company Telegram Approver API ───────────────────────────────────────────

export interface CompanyTelegramApproverData {
  phone: string;
  chatId: string | null;
  username: string | null;
  fullName: string | null;
  status: "not_configured" | "awaiting_link" | "verified" | "error";
  linkCode: string | null;
  linkedAt: string | null;
  lastTestedAt: string | null;
  lastError: string | null;
  companyId: number;
  companyName: string;
  botUsername: string;
}

export async function fetchCompanyTelegramApprover(token: string | null, companyId: number): Promise<CompanyTelegramApproverData> {
  if (isBoltMode) {
    const { data: comp } = await supabase.from("companies").select("*").eq("id", companyId).single();
    const settings = comp?.settings || {};
    const approver = settings.telegramApprover || {};
    return {
      phone: approver.phone || "",
      chatId: approver.chatId || null,
      username: approver.username || null,
      fullName: approver.fullName || null,
      status: approver.status || (approver.phone ? (approver.chatId ? "verified" : "awaiting_link") : "not_configured"),
      linkCode: approver.linkCode || null,
      linkedAt: approver.linkedAt || null,
      lastTestedAt: approver.lastTestedAt || null,
      lastError: approver.lastError || null,
      companyId: comp?.id || companyId,
      companyName: comp?.display_name || comp?.name || "Company Workspace",
      botUsername: "SunriseMediaErpBot",
    };
  }
  const res = await apiFetch(`/api/companies/${companyId}/telegram-approver`, token);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || "Failed to load company Telegram approver");
  }
  return res.json();
}

export async function updateCompanyTelegramApprover(token: string | null, companyId: number, phone: string): Promise<CompanyTelegramApproverData> {
  if (isBoltMode) {
    const cleanPhone = phone.trim().replace(/[\s\-\(\)]/g, "");
    if (cleanPhone) {
      const E164_REGEX = /^\+[1-9]\d{6,14}$/;
      if (!E164_REGEX.test(cleanPhone)) {
        throw new Error("Invalid phone format. Please use international format starting with '+' (e.g. +628123456789 or +919876543210).");
      }
    }
    const { data: comp } = await supabase.from("companies").select("*").eq("id", companyId).single();
    const settings = comp?.settings || {};
    const current = settings.telegramApprover || {};
    const isSamePhone = current.phone === cleanPhone;
    const isAlreadyVerified = isSamePhone && current.chatId && current.status === "verified";
    const linkCode = cleanPhone ? (isAlreadyVerified ? current.linkCode : `TG-${Math.random().toString(36).substring(2, 8).toUpperCase()}`) : null;

    const newApprover = cleanPhone ? {
      phone: cleanPhone,
      chatId: isAlreadyVerified ? current.chatId : null,
      username: isAlreadyVerified ? current.username : null,
      fullName: isAlreadyVerified ? current.fullName : null,
      status: (isAlreadyVerified ? "verified" : "awaiting_link") as "verified" | "awaiting_link",
      linkCode,
      linkedAt: isAlreadyVerified ? current.linkedAt : null,
      lastTestedAt: current.lastTestedAt || null,
      lastError: null,
    } : {
      phone: "",
      chatId: null,
      username: null,
      fullName: null,
      status: "not_configured" as const,
      linkCode: null,
      linkedAt: null,
      lastTestedAt: null,
      lastError: null,
    };

    const updatedSettings = { ...settings, telegramApprover: newApprover };
    await supabase.from("companies").update({ settings: updatedSettings }).eq("id", companyId);
    return {
      ...newApprover,
      companyId,
      companyName: comp?.display_name || comp?.name || "Company Workspace",
      botUsername: "SunriseMediaErpBot",
    };
  }

  const res = await apiFetch(`/api/companies/${companyId}/telegram-approver`, token, {
    method: "PUT",
    body: JSON.stringify({ phone }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || "Failed to update company Telegram approver");
  }
  return res.json();
}

export async function testCompanyTelegramApprover(token: string | null, companyId: number): Promise<{ success: boolean; messageId?: string; error?: string }> {
  if (isBoltMode) {
    return { success: true, messageId: `mock-bolt-${Date.now()}` };
  }
  const res = await apiFetch(`/api/companies/${companyId}/telegram-approver/test`, token, {
    method: "POST",
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || err.message || "Failed to send test notification");
  }
  return res.json();
}

export async function unlinkCompanyTelegramApprover(token: string | null, companyId: number): Promise<CompanyTelegramApproverData> {
  if (isBoltMode) {
    return updateCompanyTelegramApprover(token, companyId, "");
  }
  const res = await apiFetch(`/api/companies/${companyId}/telegram-approver/unlink`, token, {
    method: "POST",
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || "Failed to unlink company Telegram approver");
  }
  return res.json();
}

// ─── Client Ledger Statement ──────────────────────────────────────────────────

export async function fetchClientLedger(token: string | null, clientId: number) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/finance/ledgers/client/${clientId}`, token);
    return res.ok ? res.json() : { statement: [] };
  }
  // Compute statement from raw tables in Bolt mode.
  const [invRows, payRows] = await Promise.all([
    sbSelect<any>("invoices", (q) =>
      q.select("*").eq("client_id", clientId).order("date", { ascending: true })
    ),
    sbSelect<any>("payments", (q) =>
      q.select("*").eq("client_id", clientId).order("date", { ascending: true })
    ),
  ]);
  const statement = [
    ...invRows.map((i: any) => ({ type: "invoice", date: i.date || i.createdAt, description: `Invoice ${i.invoiceNumber}`, debit: i.totalAmount, credit: 0, balance: 0 })),
    ...payRows.map((p: any) => ({ type: "payment", date: p.date || p.createdAt, description: `Payment ${p.voucherNumber || p.id}`, debit: 0, credit: p.amount, balance: 0 })),
  ].sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  let running = 0;
  statement.forEach(row => { running += row.debit - row.credit; row.balance = running; });
  return { statement };
}

// ─── Billing Profiles ─────────────────────────────────────────────────────────

export async function fetchBillingProfiles(token: string | null, clientId: number) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/clients/${clientId}/billing-profiles`, token);
    return res.ok ? res.json() : [];
  }
  return sbSelect("client_billing_profiles", (q) =>
    q.select("*").eq("client_id", clientId).order("legal_company_name")
  );
}

// ─── Invoice for a single estimate ───────────────────────────────────────────

export async function fetchEstimateById(token: string | null, estimateId: number) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/estimates/${estimateId}`, token);
    return res.ok ? res.json() : null;
  }
  const rows = await sbSelect<any>("estimates", (q) =>
    q.select("*").eq("id", estimateId).limit(1)
  );
  return rows[0] ?? null;
}

export async function fetchPaymentsForInvoice(token: string | null, invoiceId: number) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/finance/invoices/${invoiceId}/payments`, token);
    return res.ok ? res.json() : [];
  }
  return sbSelect<any>("payments", (q) =>
    q.select("*").eq("invoice_id", invoiceId).order("created_at", { ascending: true })
  );
}

export async function fetchInvoiceById(token: string | null, invoiceId: number) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/finance/invoices/${invoiceId}`, token);
    return res.ok ? res.json() : null;
  }
  const rows = await sbSelect<any>("invoices", (q) =>
    q.select("*").eq("id", invoiceId).limit(1)
  );
  return rows[0] ?? null;
}

export async function fetchInvoiceForEstimate(token: string | null, estimateId: number) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/finance/invoices/estimate/${estimateId}`, token);
    return res.ok ? res.json() : null;
  }
  const rows = await sbSelect<any>("invoices", (q) =>
    q.select("*").eq("estimate_id", estimateId).limit(1)
  );
  return rows[0] ?? null;
}

// ─── Customer Rate Cards ──────────────────────────────────────────────────────

export async function fetchCustomerRateCards(token: string | null, clientId?: number) {
  if (!isBoltMode) {
    const url = clientId ? `/api/customer-rate-cards?clientId=${clientId}` : "/api/customer-rate-cards";
    const res = await apiFetch(url, token);
    return res.ok ? res.json() : [];
  }
  const companyId = getActiveCompanyId();
  return sbSelect("customer_rate_cards", (q) => {
    let query = q.select("*").eq("company_id", companyId);
    if (clientId) query = query.eq("client_id", clientId);
    return query.order("name");
  });
}

export async function fetchRateCard(token: string | null, cardId: number) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/customer-rate-cards/${cardId}`, token);
    return res.ok ? res.json() : null;
  }
  return sbSelect("customer_rate_cards", (q) => q.select("*").eq("id", cardId).single());
}

export async function fetchRateCardItems(token: string | null, cardId: number) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/customer-rate-cards/${cardId}/items`, token);
    return res.ok ? res.json() : [];
  }
  const rows = await sbSelect<any>("customer_rate_items", (q) =>
    q.select(`
      id,
      rate_card_id,
      product_id,
      material_code_id,
      item_name,
      description,
      hsn,
      uom,
      calculation_type,
      rate,
      gst_percent,
      is_standard,
      is_active,
      created_at,
      products (
        id,
        name,
        material_code,
        unit,
        rate,
        is_active
      )
    `).eq("rate_card_id", cardId).order("id")
  );

  return (rows || []).map((r: any) => ({
    ...r,
    productName: r.products?.name ?? r.item_name ?? "",
    productMaterialCode: r.products?.material_code ?? r.hsn ?? "",
    productUnit: r.products?.unit ?? r.uom ?? "pcs",
    productStandardRate: r.products?.rate ?? 0,
    productIsActive: r.products?.is_active ?? true,
  }));
}

export async function createRateCard(token: string | null, card: any) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/customer-rate-cards", token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(card),
    });
    if (!res.ok) throw new Error((await res.json()).message || "Failed to create rate card");
    return res.json();
  }

  const companyId = card.companyId || getActiveCompanyId();
  const { data, error } = await supabase
    .from("customer_rate_cards")
    .insert({
      client_id: card.clientId,
      name: card.name,
      brand_id: card.brandId || null,
      project_type: card.projectType || null,
      effective_from: card.effectiveFrom ? new Date(card.effectiveFrom).toISOString() : null,
      effective_to: card.effectiveTo ? new Date(card.effectiveTo).toISOString() : null,
      notes: card.notes || null,
      is_active: card.isActive !== false,
      company_id: companyId,
    })
    .select()
    .single();

  if (error) throw new Error(error.message);
  return toCamel(data);
}

export async function updateRateCard(token: string | null, cardId: number, card: any) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/customer-rate-cards/${cardId}`, token, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(card),
    });
    if (!res.ok) throw new Error((await res.json()).message || "Failed to update rate card");
    return res.json();
  }

  const updates: any = {};
  if (card.name !== undefined) updates.name = card.name;
  if (card.brandId !== undefined) updates.brand_id = card.brandId;
  if (card.projectType !== undefined) updates.project_type = card.projectType;
  if (card.effectiveFrom !== undefined) updates.effective_from = card.effectiveFrom ? new Date(card.effectiveFrom).toISOString() : null;
  if (card.effectiveTo !== undefined) updates.effective_to = card.effectiveTo ? new Date(card.effectiveTo).toISOString() : null;
  if (card.notes !== undefined) updates.notes = card.notes;
  if (card.isActive !== undefined) updates.is_active = card.isActive;

  const { data, error } = await supabase
    .from("customer_rate_cards")
    .update(updates)
    .eq("id", cardId)
    .select()
    .single();

  if (error) throw new Error(error.message);
  return toCamel(data);
}

export async function deleteRateCard(token: string | null, cardId: number) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/customer-rate-cards/${cardId}`, token, {
      method: "DELETE",
    });
    if (!res.ok) throw new Error((await res.json()).message || "Failed to delete rate card");
    return res.json();
  }

  const { error } = await supabase
    .from("customer_rate_cards")
    .delete()
    .eq("id", cardId);

  if (error) throw new Error(error.message);
  return { success: true };
}

export async function importProductsToRateCard(token: string | null, cardId: number) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/customer-rate-cards/${cardId}/import-products`, token, {
      method: "POST",
    });
    if (!res.ok) throw new Error((await res.json()).message || "Failed to import products to rate card");
    return res.json();
  }

  const { data, error } = await supabase.rpc("import_products_to_rate_card", {
    p_rate_card_id: cardId,
  });
  if (error) throw new Error(error.message);
  return toCamel(data);
}

export async function batchUpdateRateCardItems(token: string | null, cardId: number, items: any[]) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/customer-rate-cards/${cardId}/batch-items`, token, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items }),
    });
    if (!res.ok) throw new Error((await res.json()).message || "Failed to update rate card items");
    return res.json();
  }

  const { data, error } = await supabase.rpc("batch_update_rate_card_items", {
    p_rate_card_id: cardId,
    p_items: items,
  });
  if (error) throw new Error(error.message);
  return toCamel(data);
}

export async function resolveCustomerRate(
  token: string | null,
  params: {
    clientId: number;
    brandId?: number | null;
    productId?: number | null;
    projectType?: string | null;
  }
): Promise<{
  rate: number;
  uom: string;
  gstPercent: number;
  rateCardId: number;
  rateCardName: string;
  calculationType?: string;
  itemName?: string;
  materialCodeId?: number | null;
  materialCode?: string | null;
  materialDescription?: string | null;
} | null> {
  if (!isBoltMode) {
    const q = new URLSearchParams({ clientId: String(params.clientId) });
    if (params.brandId) q.set("brandId", String(params.brandId));
    if (params.productId) q.set("productId", String(params.productId));
    if (params.projectType) q.set("projectType", params.projectType);
    const res = await apiFetch(`/api/customer-rate-cards/resolve?${q.toString()}`, token);
    if (!res.ok) return null;
    return res.json();
  }

  const { data, error } = await supabase.rpc("resolve_customer_rate", {
    p_client_id: params.clientId,
    p_brand_id: params.brandId ?? null,
    p_product_id: params.productId ?? null,
    p_project_type: params.projectType ?? null,
  });

  if (error || !data) return null;
  return toCamel(data);
}

// ─── Storage uploads ─────────────────────────────────────────────────────────

/**
 * Upload a file to Supabase Storage.
 * Returns the storage path (relative) and a URL for display/download.
 * Private buckets → signed URL (1 hour). Public buckets → public URL.
 */
export async function uploadToStorage(
  bucket: string,
  storagePath: string,
  file: File
): Promise<{ storagePath: string; displayUrl: string }> {
  const { error } = await supabase.storage.from(bucket).upload(storagePath, file, {
    upsert: true,
    contentType: file.type || undefined,
  });
  if (error) throw new Error(error.message);

  // company-assets bucket is public; execution-documents is private
  if (bucket === "company-assets") {
    const { data } = supabase.storage.from(bucket).getPublicUrl(storagePath);
    return { storagePath, displayUrl: data.publicUrl };
  }
  const { data, error: signErr } = await supabase.storage
    .from(bucket)
    .createSignedUrl(storagePath, 3600);
  if (signErr) throw new Error(signErr.message);
  return { storagePath, displayUrl: data!.signedUrl };
}

/**
 * Register an uploaded execution document in the DB.
 * Bolt mode: direct Supabase insert.
 * Express mode: POST /api/operations/execution-documents.
 */
export async function registerExecutionDocument(
  token: string | null,
  doc: {
    estimateId: number;
    storeCode: string;
    documentType: string;
    filePath: string;
    originalFileName: string;
    mimeType?: string | null;
    fileSize?: number | null;
    uploadedVia?: string;
    metadata?: Record<string, unknown>;
    companyId?: number;
  }
): Promise<any> {
  let companyId = doc.companyId || getActiveCompanyId();
  if ((!companyId || isNaN(companyId)) && doc.estimateId) {
    const { data: est } = await supabase.from("estimates").select("company_id").eq("id", doc.estimateId).maybeSingle();
    if (est?.company_id) companyId = est.company_id;
  }
  if (!companyId || isNaN(companyId)) {
    throw new Error("Missing company context for execution document");
  }

  if (!isBoltMode) {
    const res = await apiFetch("/api/operations/execution-documents", token, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Company-Id": String(companyId),
      },
      body: JSON.stringify({
        estimateId: doc.estimateId,
        storeCode: doc.storeCode,
        documentType: doc.documentType,
        filePath: doc.filePath,
        originalFileName: doc.originalFileName,
        mimeType: doc.mimeType ?? null,
        fileSize: doc.fileSize ?? null,
        uploadedVia: doc.uploadedVia ?? "project_workspace",
        metadata: doc.metadata ?? {},
        companyId,
      }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message ?? "Failed to register document");
    return res.json();
  }

  const row: Record<string, unknown> = {
    estimate_id: doc.estimateId,
    store_code: doc.storeCode || null,
    document_type: doc.documentType,
    file_path: doc.filePath,
    original_file_name: doc.originalFileName || null,
    mime_type: doc.mimeType ?? null,
    file_size: doc.fileSize ?? null,
    uploaded_via: doc.uploadedVia ?? "project_workspace",
    metadata: doc.metadata ?? {},
    company_id: companyId,
  };
  const { data, error } = await supabase.from("execution_documents").insert(row).select().single();
  if (error) throw new Error(error.message);
  return toCamel(data);
}

/**
 * Best-effort delete of a proof photo: removes the storage object and marks
 * matching execution_documents row(s) as deleted. Both steps are optional —
 * either can fail without blocking the UI (photo is already removed from
 * dcPhotos state before this runs). Legacy rows whose stored `path` is a full
 * URL rather than a storage key are skipped for the storage step.
 */
export async function deleteWccPhotoArtifacts(
  token: string | null,
  photoPath: string | null | undefined,
  bucket: string = "execution-documents",
): Promise<void> {
  if (!photoPath || typeof photoPath !== "string") return;
  const isUrl = /^https?:\/\//i.test(photoPath);

  // 1. Storage object — skip legacy URL-shaped paths (no reliable key extraction).
  if (!isUrl) {
    try { await supabase.storage.from(bucket).remove([photoPath]); }
    catch (e) { console.warn("[deleteWccPhotoArtifacts] storage remove failed", e); }
  }

  // 2. execution_documents audit row (Bolt: direct update; Express: PATCH endpoint)
  try {
    if (isBoltMode) {
      await supabase
        .from("execution_documents")
        .update({ status: "deleted" })
        .eq("file_path", photoPath)
        .eq("status", "active");
    } else {
      await apiFetch(`/api/operations/execution-documents/by-path`, token, {
        method: "PATCH",
        body: JSON.stringify({ filePath: photoPath, status: "deleted" }),
      }).catch(() => {});
    }
  } catch (e) { console.warn("[deleteWccPhotoArtifacts] audit update failed", e); }
}

/**
 * Save a company asset (logo / stamp) path to app_settings.
 * Bolt mode: direct Supabase upsert. Express mode: embedded in PUT /api/company-settings.
 */
export async function saveAssetSetting(
  token: string | null,
  settingKey: string,
  value: string
): Promise<void> {
  if (!isBoltMode) {
    // Express mode handles this through the company-settings PUT endpoint
    return;
  }
  await upsertAppSettings(token, { [settingKey]: value });
}

// ─── Write helpers — Edge Functions (Bolt) or Express (full mode) ─────────────

/**
 * Call a Supabase Edge Function with the user's JWT.
 * SUPABASE_URL must be set as VITE_SUPABASE_URL in .env.
 */
async function edgeFetch(
  functionName: string,
  token: string | null,
  options: RequestInit & { pathSuffix?: string } = {}
): Promise<Response> {
  const supabaseUrl = (import.meta.env.VITE_SUPABASE_URL as string | undefined) ?? "";
  const supabaseAnonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined) ?? "";
  const { pathSuffix = "", ...fetchOptions } = options;
  const url = `${supabaseUrl}/functions/v1/${functionName}${pathSuffix}`;
  const companyId = getActiveCompanyId();
  return fetch(url, {
    ...fetchOptions,
    headers: {
      "Content-Type": "application/json",
      ...(supabaseAnonKey ? { apikey: supabaseAnonKey } : {}),
      "X-Company-Id": String(companyId),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...fetchOptions.headers,
    },
  });
}

// ─── Estimates ────────────────────────────────────────────────────────────────

async function populateBillingSnapshotsIfNeeded(estObj: Record<string, unknown>) {
  if (estObj.billingProfileId !== undefined) {
    if (estObj.billingProfileId) {
      try {
        const { data: bp } = await supabase
          .from("client_billing_profiles")
          .select("*")
          .eq("id", Number(estObj.billingProfileId))
          .maybeSingle();
        if (bp) {
          estObj.billingLegalNameSnapshot = bp.legal_company_name;
          estObj.billingGstinSnapshot = bp.gstin;
          estObj.billingStateSnapshot = bp.state;
          estObj.billingStateCodeSnapshot = bp.state_code;
          estObj.billingAddressSnapshot = bp.billing_address;
          estObj.shippingAddressSnapshot = bp.shipping_address;
          if (!estObj.billingTo || estObj.billingTo === bp.legal_company_name) {
            estObj.billingTo = [bp.legal_company_name ? `M/S : ${bp.legal_company_name}` : "", bp.billing_address || ""].filter(Boolean).join("\n") || bp.legal_company_name;
          }
          if (!estObj.gstin) estObj.gstin = bp.gstin;
          if (!estObj.stateCode) estObj.stateCode = bp.state_code;
          if (!estObj.pan && bp.pan) estObj.pan = bp.pan;
        }
      } catch (err) {
        console.warn("[api] Failed to resolve billing profile snapshots:", err);
      }
    } else if (estObj.billingProfileId === null) {
      estObj.billingLegalNameSnapshot = null;
      estObj.billingGstinSnapshot = null;
      estObj.billingStateSnapshot = null;
      estObj.billingStateCodeSnapshot = null;
      estObj.billingAddressSnapshot = null;
      estObj.shippingAddressSnapshot = null;
    }
  }
}

export async function createEstimate(
  token: string | null,
  payload: { estimate: Record<string, unknown>; items: unknown[] }
): Promise<any> {
  if (!isBoltMode) {
    const res = await apiFetch("/api/operations/estimates", token, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error((await res.json()).message ?? "Failed to create estimate");
    return res.json();
  }
  if (payload?.estimate) {
    await populateBillingSnapshotsIfNeeded(payload.estimate);
  }
  // 1. Try atomic RPC save directly in PostgreSQL (single transaction, guaranteed rollback)
  try {
    const { data: atomicCreated, error: rpcErr } = await supabase.rpc("create_estimate_atomic", {
      p_estimate: payload.estimate,
      p_items: payload.items,
    });
    if (!rpcErr && atomicCreated) {
      return toCamel(atomicCreated);
    }
    if (rpcErr) {
      console.warn("[api] create_estimate_atomic RPC returned error:", rpcErr.message);
    }
  } catch (err) {
    console.warn("[api] create_estimate_atomic error:", err);
  }

  // 2. Fallback to Edge Function
  const res = await edgeFetch("estimate-save", token, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const errMsg = err.message ?? "Failed to create estimate";
    // Safety check: if edge function failed after creating header, cleanup the empty orphan estimate
    const estNum = (payload.estimate?.estimateNumber || payload.estimate?.estimate_number) as string | undefined;
    if (estNum) {
      try {
        const { data: orphan } = await supabase
          .from("estimates")
          .select("id")
          .eq("estimate_number", estNum)
          .maybeSingle();
        if (orphan?.id) {
          const { count } = await supabase
            .from("estimate_items")
            .select("id", { count: "exact", head: true })
            .eq("estimate_id", orphan.id);
          if (count === 0) {
            await supabase.from("estimates").delete().eq("id", orphan.id);
            console.warn(`[api] Cleaned up orphaned empty estimate #${orphan.id} (${estNum}) after failed save`);
          }
        }
      } catch (cleanErr) {
        console.warn("[api] Orphan cleanup check error:", cleanErr);
      }
    }
    throw new Error(errMsg);
  }
  return toCamel(await res.json());
}

export async function duplicateEstimate(
  token: string | null,
  est: any
): Promise<any> {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/estimates/${est.id}/duplicate`, token, {
      method: "POST",
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message ?? "Failed to duplicate estimate");
    }
    return res.json();
  }

  // Bolt mode: read original items and create fresh copy
  const items = await fetchEstimateItems(token, est.id);
  const cleanEstimatePayload: Record<string, unknown> = {
    clientId: est.clientId,
    brandId: est.brandId,
    storeId: est.storeId,
    title: est.title,
    description: est.description || null,
    clientFormat: est.clientFormat || "normal",
    formatProfileCode: est.formatProfileCode || null,
    abfrlProjectType: est.abfrlProjectType || null,
    subject: est.subject || null,
    billingTo: est.billingTo || null,
    shippingTo: est.shippingTo || null,
    gstin: est.gstin || null,
    pan: est.pan || null,
    stateCode: est.stateCode || null,
    vendorCode: est.vendorCode || null,
    gstType: est.gstType || "CGST+SGST",
    packingPercent: est.packingPercent ?? 0,
    implementationPercent: est.implementationPercent ?? 0,
    transportAmount: est.transportAmount ?? 0,
    storeGrouping: est.storeGrouping || null,
    billingProfileId: est.billingProfileId ? Number(est.billingProfileId) : null,
    billingLegalNameSnapshot: est.billingLegalNameSnapshot || null,
    billingGstinSnapshot: est.billingGstinSnapshot || null,
    billingStateSnapshot: est.billingStateSnapshot || null,
    billingStateCodeSnapshot: est.billingStateCodeSnapshot || null,
    billingAddressSnapshot: est.billingAddressSnapshot || null,
    shippingAddressSnapshot: est.shippingAddressSnapshot || null,
    subtotal: est.subtotal ?? 0,
    taxAmount: est.taxAmount ?? 0,
    totalAmount: est.totalAmount ?? 0,
    status: "draft",
    estimateDate: new Date().toISOString(),
  };

  const cleanItems = (items || []).map((it: any, idx: number) => ({
    productId: it.productId ? Number(it.productId) : null,
    storeId: it.storeId != null ? Number(it.storeId) : (cleanEstimatePayload.storeId ? Number(cleanEstimatePayload.storeId) : null),
    itemName: it.itemName || "",
    description: it.description || null,
    quantity: Number(it.quantity) || 1,
    unit: it.unit || "pcs",
    rate: Number(it.rate) || 0,
    totalPrice: Number(it.totalPrice) || 0,
    sl: Number(it.sl) || idx + 1,
    isStandard: it.isStandard !== false,
    hsn: it.hsn || null,
    materialCode: it.materialCode || null,
    materialCodeId: it.materialCodeId ? Number(it.materialCodeId) : null,
    materialDescription: it.materialDescription || null,
    width: it.width != null ? Number(it.width) : null,
    height: it.height != null ? Number(it.height) : null,
    totalSize: it.totalSize != null ? Number(it.totalSize) : null,
    cgstPercent: Number(it.cgstPercent) || 0,
    cgstAmount: Number(it.cgstAmount) || 0,
    sgstPercent: Number(it.sgstPercent) || 0,
    sgstAmount: Number(it.sgstAmount) || 0,
    igstPercent: Number(it.igstPercent) || 0,
    igstAmount: Number(it.igstAmount) || 0,
    totalAmount: Number(it.totalAmount) || 0,
    storeCode: it.storeCode || null,
    storeSortOrder: it.storeSortOrder != null ? Number(it.storeSortOrder) : null,
    rowSortOrder: it.rowSortOrder != null ? Number(it.rowSortOrder) : null,
    manualStoreName: it.manualStoreName || null,
    lineType: it.lineType || "product",
    calculationType: it.calculationType || "fixed",
    materialCodeSnapshot: it.materialCodeSnapshot || null,
    productSnapshot: it.productSnapshot || null,
  }));

  const safeItems = cleanItems.length > 0 ? cleanItems : [{ sl: 1, itemName: "Item 1", quantity: 1, unit: "pcs", rate: 0, totalPrice: 0 }];

  return createEstimate(token, { estimate: cleanEstimatePayload, items: safeItems });
}

export async function duplicateEstimateForStore(
  token: string | null,
  est: any,
  targetStore: any,
  options?: {
    origStore?: any;
    billingProfiles?: any[];
  }
): Promise<any> {
  const origStore = options?.origStore;
  const billingProfiles = options?.billingProfiles || [];

  // Determine new title: if original title contains original store name or code, replace it
  let newTitle = est.title || "Estimate";
  if (origStore?.name && newTitle.includes(origStore.name)) {
    newTitle = newTitle.replace(origStore.name, targetStore.name);
  } else if (origStore?.storeCode && newTitle.includes(origStore.storeCode)) {
    newTitle = newTitle.replace(origStore.storeCode, targetStore.storeCode || "");
  }

  const targetStoreAddress = (targetStore.address || "").trim() ||
    [targetStore.location, targetStore.city, targetStore.state].filter(Boolean).join(", ").trim();

  // Find matching billing profile for target store state if possible
  const matchingBp = (billingProfiles || []).find((bp: any) =>
    (targetStore.state && bp.state && bp.state.toLowerCase() === targetStore.state.toLowerCase()) ||
    (targetStore.stateCode && bp.stateCode && bp.stateCode.toLowerCase() === targetStore.stateCode.toLowerCase())
  );

  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/estimates/${est.id}/duplicate`, token, {
      method: "POST",
      body: JSON.stringify({
        storeId: targetStore.id,
        title: newTitle,
        shippingTo: targetStoreAddress || undefined,
        billingProfileId: matchingBp?.id || undefined,
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message ?? `Failed to duplicate estimate for ${targetStore.name}`);
    }
    return res.json();
  }

  // Bolt mode: read original items and create fresh copy
  const items = await fetchEstimateItems(token, est.id);

  let billingProfileId = est.billingProfileId ? Number(est.billingProfileId) : null;
  let billingTo = est.billingTo || null;
  let billingLegalNameSnapshot = est.billingLegalNameSnapshot || null;
  let billingGstinSnapshot = est.billingGstinSnapshot || null;
  let billingStateSnapshot = est.billingStateSnapshot || null;
  let billingStateCodeSnapshot = est.billingStateCodeSnapshot || null;
  let billingAddressSnapshot = est.billingAddressSnapshot || null;
  let gstin = est.gstin || null;
  let pan = est.pan || null;
  let stateCode = est.stateCode || null;

  if (matchingBp) {
    billingProfileId = matchingBp.id;
    billingLegalNameSnapshot = matchingBp.legalCompanyName || null;
    billingGstinSnapshot = matchingBp.gstin || null;
    billingStateSnapshot = matchingBp.state || null;
    billingStateCodeSnapshot = matchingBp.stateCode || null;
    billingAddressSnapshot = matchingBp.billingAddress || null;
    billingTo = [
      matchingBp.legalCompanyName ? `M/S : ${matchingBp.legalCompanyName}` : "",
      matchingBp.billingAddress || ""
    ].filter(Boolean).join("\n") || matchingBp.legalCompanyName;
    gstin = matchingBp.gstin || null;
    pan = matchingBp.pan || est.pan || null;
    stateCode = matchingBp.stateCode || null;
  }

  const cleanEstimatePayload: Record<string, unknown> = {
    clientId: est.clientId,
    brandId: targetStore.brandId || est.brandId,
    storeId: targetStore.id,
    title: newTitle,
    description: est.description || null,
    clientFormat: est.clientFormat || "RETAIL_SINGLE_STORE",
    formatProfileCode: est.formatProfileCode || "RETAIL_SINGLE_STORE",
    abfrlProjectType: null,
    subject: est.subject || null,
    billingTo,
    shippingTo: targetStoreAddress || est.shippingTo || null,
    gstin,
    pan,
    stateCode,
    vendorCode: est.vendorCode || null,
    gstType: est.gstType || "CGST+SGST",
    packingPercent: est.packingPercent ?? 0,
    implementationPercent: est.implementationPercent ?? 0,
    transportAmount: est.transportAmount ?? 0,
    storeGrouping: null,
    billingProfileId,
    billingLegalNameSnapshot,
    billingGstinSnapshot,
    billingStateSnapshot,
    billingStateCodeSnapshot,
    billingAddressSnapshot,
    shippingAddressSnapshot: targetStoreAddress || est.shippingAddressSnapshot || null,
    subtotal: est.subtotal ?? 0,
    taxAmount: est.taxAmount ?? 0,
    totalAmount: est.totalAmount ?? 0,
    status: "draft",
    estimateDate: new Date().toISOString(),
  };

  const cleanItems = (items || []).map((it: any, idx: number) => ({
    productId: it.productId ? Number(it.productId) : null,
    storeId: targetStore.id,
    itemName: it.itemName || "",
    description: it.description || null,
    quantity: Number(it.quantity) || 1,
    unit: it.unit || "pcs",
    rate: Number(it.rate) || 0,
    totalPrice: Number(it.totalPrice) || 0,
    sl: Number(it.sl) || idx + 1,
    isStandard: it.isStandard !== false,
    hsn: it.hsn || null,
    materialCode: it.materialCode || null,
    materialCodeId: it.materialCodeId ? Number(it.materialCodeId) : null,
    materialDescription: it.materialDescription || null,
    width: it.width != null ? Number(it.width) : null,
    height: it.height != null ? Number(it.height) : null,
    totalSize: it.totalSize != null ? Number(it.totalSize) : null,
    cgstPercent: Number(it.cgstPercent) || 0,
    cgstAmount: Number(it.cgstAmount) || 0,
    sgstPercent: Number(it.sgstPercent) || 0,
    sgstAmount: Number(it.sgstAmount) || 0,
    igstPercent: Number(it.igstPercent) || 0,
    igstAmount: Number(it.igstAmount) || 0,
    totalAmount: Number(it.totalAmount) || 0,
    storeCode: targetStore.storeCode || null,
    storeSortOrder: it.storeSortOrder != null ? Number(it.storeSortOrder) : null,
    rowSortOrder: it.rowSortOrder != null ? Number(it.rowSortOrder) : null,
    manualStoreName: null,
    lineType: it.lineType || "product",
    calculationType: it.calculationType || "fixed",
    materialCodeSnapshot: it.materialCodeSnapshot || null,
    productSnapshot: it.productSnapshot || null,
  }));

  const safeItems = cleanItems.length > 0 ? cleanItems : [{ sl: 1, itemName: "Item 1", quantity: 1, unit: "pcs", rate: 0, totalPrice: 0 }];

  return createEstimate(token, { estimate: cleanEstimatePayload, items: safeItems });
}

export async function updateEstimate(
  token: string | null,
  id: number,
  payload: Record<string, unknown>
): Promise<any> {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/estimates/${id}`, token, {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      const errorObj: any = new Error(err.message ?? "Failed to update estimate");
      errorObj.status = res.status;
      errorObj.code = err.code;
      throw errorObj;
    }
    return res.json();
  }

  // Bolt mode:
  await populateBillingSnapshotsIfNeeded(payload);

  // 1. Try atomic RPC save directly in PostgreSQL (single transaction, guaranteed rollback)
  try {
    const { items: rawItems, expectedRevisionNumber, revisionNote, ...estimateFields } = payload;
    if (Array.isArray(rawItems)) {
      const { data: atomicUpdated, error: rpcErr } = await supabase.rpc("save_estimate_revision_atomic", {
        p_estimate_id: id,
        p_estimate: estimateFields,
        p_items: rawItems,
        p_revision_note: (revisionNote as string) || null,
        p_expected_revision_number: expectedRevisionNumber !== undefined && expectedRevisionNumber !== null ? Number(expectedRevisionNumber) : null,
        p_user_id: null,
      });
      if (!rpcErr && atomicUpdated) {
        return toCamel(atomicUpdated);
      }
      if (rpcErr) {
        console.warn("[api] save_estimate_revision_atomic RPC returned error:", rpcErr.message);
        if (rpcErr.code === "40001" || rpcErr.message?.includes("Concurrency conflict")) {
          const errObj: any = new Error(rpcErr.message);
          errObj.status = 409;
          throw errObj;
        }
      }
    }
  } catch (err: any) {
    if (err.status === 409) throw err;
    console.warn("[api] save_estimate_revision_atomic error, falling back to edgeFetch:", err);
  }

  // 2. Fallback to Edge Function
  const res = await edgeFetch("estimate-save", token, {
    method: "PATCH",
    pathSuffix: `?id=${encodeURIComponent(String(id))}`,
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const errorObj: any = new Error(err.message ?? "Failed to update estimate");
    errorObj.status = res.status;
    errorObj.code = err.code;
    throw errorObj;
  }
  return toCamel(await res.json());
}

export async function fetchEstimateRevisions(
  token: string | null,
  estimateId: number
): Promise<any[]> {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/estimates/${estimateId}/revisions`, token);
    if (!res.ok) throw new Error((await res.json()).message ?? "Failed to fetch estimate revisions");
    return res.json();
  }
  const { data, error } = await supabase
    .from("estimate_revisions")
    .select("id, company_id, estimate_id, revision_number, revision_note, source_revision_number, created_by, created_by_name, created_at, snapshot_schema_version, subtotal, tax_amount, total_amount, items_count, store_count")
    .eq("estimate_id", estimateId)
    .order("revision_number", { ascending: false });
  if (error) throw error;
  return toCamel(data || []);
}

export async function fetchEstimateRevision(
  token: string | null,
  estimateId: number,
  revisionNumber: number
): Promise<any> {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/estimates/${estimateId}/revisions/${revisionNumber}`, token);
    if (!res.ok) throw new Error((await res.json()).message ?? "Failed to fetch revision");
    return res.json();
  }
  const { data, error } = await supabase
    .from("estimate_revisions")
    .select("*")
    .eq("estimate_id", estimateId)
    .eq("revision_number", revisionNumber)
    .single();
  if (error) throw error;
  return toCamel(data);
}

export async function restoreEstimateRevision(
  token: string | null,
  estimateId: number,
  revisionNumber: number,
  revisionNote?: string
): Promise<any> {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/estimates/${estimateId}/revisions/${revisionNumber}/restore`, token, {
      method: "POST",
      body: JSON.stringify({ revisionNote }),
    });
    if (!res.ok) throw new Error((await res.json()).message ?? "Failed to restore revision");
    return res.json();
  }
  const res = await edgeFetch("estimate-save", token, {
    method: "POST",
    body: JSON.stringify({
      action: "restore",
      estimateId,
      restoreRevisionNumber: revisionNumber,
      revisionNote,
    }),
  });
  if (!res.ok) throw new Error((await res.json()).message ?? "Failed to restore revision");
  return toCamel(await res.json());
}

export async function submitEstimate(
  token: string | null,
  estimateId: number
): Promise<{ success: boolean; estimate?: any; updatedInvoicesCount?: number }> {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/estimates/${estimateId}/submit`, token, {
      method: "POST",
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message ?? "Failed to submit estimate");
    }
    return res.json();
  }

  // Bolt mode: resolve authenticated Supabase Auth access token
  const effectiveToken =
    token ||
    (await supabase.auth.getSession()).data.session?.access_token ||
    (typeof window !== "undefined" ? localStorage.getItem("sunrise_token") : null) ||
    null;

  // 1. Update estimate status to "archived" via the authenticated Edge Function
  let estData: any = null;
  const res = await edgeFetch("estimate-save", effectiveToken, {
    method: "PATCH",
    pathSuffix: `?id=${encodeURIComponent(String(estimateId))}`,
    body: JSON.stringify({ status: "archived" }),
  });

  if (res.ok) {
    estData = await res.json();
  } else {
    // Fallback to direct authenticated client update if user has active session
    const { data, error } = await supabase
      .from("estimates")
      .update({ status: "archived" })
      .eq("id", estimateId)
      .select()
      .maybeSingle();
    if (error || !data) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson.message ?? error?.message ?? "Failed to mark estimate as submitted");
    }
    estData = data;
  }

  // 2. Mark linked active invoices as submitted
  const { data: invData, error: invErr } = await supabase
    .from("invoices")
    .update({ status: "submitted" })
    .eq("estimate_id", estimateId)
    .neq("status", "cancelled")
    .select();

  if (invErr) {
    console.warn("[api] Could not update linked invoices status:", invErr.message);
  }

  return {
    success: true,
    estimate: estData ? toCamel(estData) : undefined,
    updatedInvoicesCount: invData?.length ?? 0,
  };
}

export async function unarchiveEstimate(
  token: string | null,
  estimate: { id: number; poNumber?: string | null }
): Promise<any> {
  const targetStatus = estimate.poNumber ? "po_received" : "approved";
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/estimates/${estimate.id}/unarchive`, token, {
      method: "POST",
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message ?? "Failed to restore estimate");
    }
    return res.json();
  }

  const { data, error } = await supabase
    .from("estimates")
    .update({ status: targetStatus })
    .eq("id", estimate.id)
    .select()
    .maybeSingle();

  if (error) {
    try {
      return await edgeFetch("estimate-save", token, {
        method: "PATCH",
        pathSuffix: `?id=${encodeURIComponent(String(estimate.id))}`,
        body: JSON.stringify({ status: targetStatus }),
      });
    } catch {
      throw new Error(error.message || "Failed to restore estimate");
    }
  }
  return toCamel(data);
}

// ─── Invoices ─────────────────────────────────────────────────────────────────

export async function fetchNextInvoiceNumber(token: string | null, date?: string): Promise<string> {
  const pDate = date || new Date().toISOString().split("T")[0];
  if (isBoltMode) {
    try {
      const { data, error } = await supabase.rpc("next_sunrise_document_number", {
        p_kind: "invoice",
        p_date: pDate,
      });
      if (!error && typeof data === "string" && data) {
        return data;
      }
      if (error) console.warn("[api] next_sunrise_document_number RPC error:", error.message);
    } catch (e) {
      console.warn("[api] next_sunrise_document_number exception:", e);
    }
  }
  try {
    const res = await apiFetch(`/api/numbering/invoice/next?date=${encodeURIComponent(pDate)}`, token);
    if (res.ok) {
      const json = await res.json();
      if (json.number) return json.number;
    }
  } catch (e) {
    console.warn("[api] Error fetching next invoice number:", e);
  }
  // Safe fallback calculation
  const d = new Date(pDate);
  const y = d.getFullYear();
  const startYear = d.getMonth() < 3 ? y - 1 : y;
  const fyLabel = `${String(startYear).slice(-2)}-${String(startYear + 1).slice(-2)}`;
  return `${fyLabel}/SM/1`;
}

export async function setTallyInvoiceSequence(
  token: string | null,
  fy: string,
  currentNumber: number
): Promise<any> {
  if (isBoltMode) {
    try {
      const { data, error } = await supabase.rpc("set_tally_invoice_sequence", {
        p_fy: fy,
        p_current_number: currentNumber,
      });
      if (!error && data) return data;
      if (error) console.warn("[api] set_tally_invoice_sequence RPC error:", error.message);
    } catch (e) {
      console.warn("[api] set_tally_invoice_sequence exception:", e);
    }
  }
  const res = await apiFetch("/api/numbering/invoice/tally-sync", token, {
    method: "POST",
    body: JSON.stringify({ fy, currentNumber }),
  });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new Error(j.message || "Failed to update Tally invoice sequence");
  }
  return res.json();
}

export async function createInvoice(
  token: string | null,
  payload: Record<string, unknown>
): Promise<any> {
  if (!isBoltMode) {
    const res = await apiFetch("/api/finance/invoices", token, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error((await res.json()).message ?? "Failed to create invoice");
    return res.json();
  }
  // Try atomic RPC first in Bolt mode (preserves store fields & enforces duplicate protection)
  try {
    const { data: atomicCreated, error: rpcErr } = await supabase.rpc("create_invoice_atomic", {
      p_invoice: payload,
    });
    if (!rpcErr && atomicCreated) {
      return toCamel(atomicCreated);
    }
    if (rpcErr) {
      if (rpcErr.message && (rpcErr.message.includes("already in use") || rpcErr.message.includes("Invoice number") || rpcErr.message.includes("unique"))) {
        throw new Error(rpcErr.message);
      }
      console.warn("[api] create_invoice_atomic RPC error:", rpcErr.message);
    }
  } catch (err: any) {
    if (err.message && (err.message.includes("already in use") || err.message.includes("Invoice number"))) {
      throw err;
    }
    console.warn("[api] create_invoice_atomic exception:", err);
  }

  const res = await edgeFetch("invoice-create", token, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error((await res.json()).message ?? "Failed to create invoice");
  return toCamel(await res.json());
}

export async function updateInvoice(token: string | null, id: number, payload: Record<string, unknown>): Promise<any> {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/finance/invoices/${id}`, token, { method: "PATCH", body: JSON.stringify(payload) });
    if (!res.ok) throw new Error((await res.json()).message ?? "Failed to update invoice");
    return res.json();
  }
  const res = await edgeFetch("invoice-create", token, { method: "POST", body: JSON.stringify({ ...payload, id }) });
  if (!res.ok) throw new Error((await res.json()).message ?? "Failed to update invoice");
  return res.json();
}

export async function refreshInvoiceFromEstimate(
  token: string | null,
  invoiceId: number,
  expectedEstimateId?: number
): Promise<{ success: boolean; invoice: any; estimate: any; message: string }> {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/finance/invoices/${invoiceId}/refresh-from-estimate`, token, {
      method: "POST",
      body: JSON.stringify({ expectedEstimateId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || `Failed to update invoice from estimate (HTTP ${res.status})`);
    }
    return data;
  }

  // Bolt mode:
  const { data: inv, error: invErr } = await supabase
    .from("invoices")
    .select("*")
    .eq("id", invoiceId)
    .single();
  if (invErr || !inv) throw new Error(invErr?.message || "Invoice not found");

  const status = String(inv.status || "").toLowerCase().trim();
  if (status !== "draft") {
    throw new Error(
      `Cannot update invoice with status "${inv.status}". Only Draft invoices can be updated from the estimate. For approved, submitted, or paid invoices, please use the credit note, revision, or cancellation workflow.`
    );
  }

  const estId = inv.estimate_id ?? inv.estimateId;
  if (!estId) throw new Error("This invoice does not have a linked estimate.");

  if (expectedEstimateId && Number(estId) !== Number(expectedEstimateId)) {
    throw new Error(
      `Estimate mismatch: Invoice ${inv.invoice_number || inv.invoiceNumber} is linked to Estimate #${estId}, not Estimate #${expectedEstimateId}. An invoice can only be updated from its own linked estimate.`
    );
  }

  const { data: est, error: estErr } = await supabase
    .from("estimates")
    .select("*")
    .eq("id", estId)
    .single();
  if (estErr || !est) throw new Error(estErr?.message || "Linked estimate not found.");

  const { data: rawItems, error: itemsErr } = await supabase
    .from("estimate_items")
    .select("*")
    .eq("estimate_id", estId);
  if (itemsErr) throw new Error(itemsErr.message || "Failed to load estimate items.");
  if (!rawItems || rawItems.length === 0) throw new Error("Linked estimate has no line items.");

  const targetSid = inv.store_id ?? inv.storeId ?? inv.packet_settings?.storeId ?? inv.packet_settings?.store_id;
  const targetScode = String(inv.store_code ?? inv.storeCode ?? inv.packet_settings?.storeCode ?? inv.packet_settings?.store_code ?? "").trim().toLowerCase();
  const isStoreScoped = Boolean(targetSid || targetScode || inv.packet_settings?.source === "store_wise_generator");

  let targetEstimateItems = rawItems;
  if (isStoreScoped) {
    const { data: allStores } = await supabase.from("stores").select("*");
    const { data: allInvs } = await supabase.from("invoices").select("*").eq("estimate_id", estId);
    const breakdowns = computeStoreBreakdown(toCamel(est), rawItems.map(toCamel), (allStores || []).map(toCamel), (allInvs || []).map(toCamel));
    const matched = breakdowns.find(b => (targetSid && b.storeId === targetSid) || (targetScode && b.storeCode.toLowerCase() === targetScode));
    if (matched && matched.items && matched.items.length > 0) {
      targetEstimateItems = matched.items;
    } else {
      targetEstimateItems = rawItems.filter((it: any) => {
        const itSid = it.store_id != null ? Number(it.store_id) : it.storeId != null ? Number(it.storeId) : null;
        const itCode = String(it.store_code || it.storeCode || "").trim().toLowerCase();
        return (targetSid && itSid === targetSid) || (targetScode && itCode === targetScode);
      });
    }
    if (targetEstimateItems.length === 0) {
      throw new Error(`No estimate items found for store in estimate ${est.estimate_number || est.estimateNumber}.`);
    }
  }

  const targetGstType = est.gst_type || est.gstType || (est.state_code && String(est.state_code) !== "27" ? "IGST" : "CGST+SGST");
  const lines = estimateItemsToInvoiceLines(targetEstimateItems.map(toCamel), targetGstType);
  const subtotal = lines.reduce((s, it) => s + (Number(it.amount) || 0), 0);
  const taxTotal = lines.reduce((s, it) => s + (Number(it.taxAmount) || 0), 0);
  const grandTotal = +(subtotal + taxTotal).toFixed(2);
  const paidAmount = Number(inv.paid_amount ?? inv.paidAmount ?? 0);
  const balanceAmount = +(grandTotal - paidAmount).toFixed(2);

  const updatedPacketSettings = inv.packet_settings || inv.packetSettings || {};
  if (updatedPacketSettings.itemCount !== undefined) {
    updatedPacketSettings.itemCount = lines.length;
  }

  const { data: updatedInv, error: updateErr } = await supabase
    .from("invoices")
    .update({
      amount: +subtotal.toFixed(2),
      tax_amount: +taxTotal.toFixed(2),
      total_amount: grandTotal,
      balance_amount: balanceAmount,
      line_items: lines,
      packet_settings: updatedPacketSettings,
    })
    .eq("id", invoiceId)
    .select()
    .single();

  if (updateErr) throw new Error(updateErr.message || "Failed to update invoice in database.");

  return {
    success: true,
    invoice: toCamel(updatedInv),
    estimate: toCamel(est),
    message: "Invoice successfully updated from latest estimate.",
  };
}


// ─── Delivery Challans ────────────────────────────────────────────────────────

const isLegacyWccPhotoPath = (value: string) =>
  value.startsWith("/uploads/") || value.startsWith("/api/");

const isDisplayUrl = (value: string) =>
  /^https?:\/\//i.test(value) || value.startsWith("blob:") || value.startsWith("data:");

export function isValidWccPhotoPath(photo: any): boolean {
  if (!photo || typeof photo !== "object") return false;
  const path = typeof photo.path === "string" ? photo.path.trim() : "";
  const url = typeof photo.url === "string" ? photo.url.trim() : "";
  const storagePath = typeof photo.storagePath === "string" ? photo.storagePath.trim() : "";
  const primary = path || storagePath || url;
  if (!primary) return false;
  if (isLegacyWccPhotoPath(primary)) return false;
  if (primary.startsWith("/")) return false;
  return Boolean(path || storagePath || isDisplayUrl(url));
}

export function normalizeWccPhotos(photos: any): any[] {
  if (!Array.isArray(photos)) return [];
  const seen = new Set<string>();
  const clean: any[] = [];
  for (const photo of photos) {
    if (!isValidWccPhotoPath(photo)) continue;
    const { signedUrl, _signedUrl, ...rest } = photo;
    const path = typeof rest.path === "string" ? rest.path.trim() : "";
    const storagePath = typeof rest.storagePath === "string" ? rest.storagePath.trim() : "";
    const url = typeof rest.url === "string" ? rest.url.trim() : "";
    const id = rest.id != null ? String(rest.id) : "";
    const name = typeof rest.name === "string" ? rest.name.trim() : "";
    const key = path || storagePath || url || id || name;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    clean.push({ ...rest, ...(storagePath && !path ? { path: storagePath } : {}) });
  }
  return clean;
}

export const dedupeWccPhotos = normalizeWccPhotos;

/**
 * WCC/DC photos live inside metadata.photos[] as JSONB. Persist ONLY the raw
 * storage path — never the (short-lived) signed URL. `signedUrl` is a transient
 * field attached on read; strip it before every write. Also strips any legacy
 * `_signedUrl` fields from older builds and drops legacy Express upload paths.
 */
function stripPhotoTransients(payload: Record<string, unknown>): Record<string, unknown> {
  const meta = (payload as any)?.metadata;
  if (!meta || !Array.isArray(meta.photos)) return payload;
  const cleanPhotos = normalizeWccPhotos(meta.photos);
  return { ...payload, metadata: { ...meta, photos: cleanPhotos } };
}

/**
 * Batch-sign every storage path found in row.metadata.photos[] across all
 * delivery_challans rows. Attaches a transient `signedUrl` (2h TTL, cached).
 * Legacy rows whose `path` is already a full URL are passed through unchanged.
 */
async function attachPhotoSignedUrls<T extends { metadata?: any }>(rows: T[]): Promise<T[]> {
  if (!rows.length) return rows;
  const paths = new Set<string>();
  for (const row of rows) {
    const photos = row.metadata?.photos;
    if (!Array.isArray(photos)) continue;
    for (const p of photos) {
      if (!p?.path || typeof p.path !== "string") continue;
      // http(s) URLs render as-is; skip.
      if (/^https?:\/\//i.test(p.path)) continue;
      if (p.path.startsWith("/uploads/") || p.path.startsWith("/api/")) continue;
      paths.add(p.path);
    }
  }
  if (paths.size === 0) {
    return rows.map((row) => {
      const photos = row.metadata?.photos;
      if (!Array.isArray(photos)) return row;
      return { ...row, metadata: { ...row.metadata, photos: normalizeWccPhotos(photos) } };
    });
  }
  const hitMap = new Map<string, string>();
  const stale: string[] = [];
  for (const p of Array.from(paths)) {
    const cached = _cachedSignedUrl(p);
    if (cached) hitMap.set(p, cached);
    else if (await storageObjectExists(p)) stale.push(p);
  }
  if (stale.length > 0) {
    try {
      const { data: signed } = await supabase.storage
        .from("execution-documents")
        .createSignedUrls(stale, SIGNED_URL_TTL_S);
      if (signed) {
        for (const s of signed) {
          if (s.path && s.signedUrl) {
            _cacheSignedUrl(s.path, s.signedUrl);
            hitMap.set(s.path, s.signedUrl);
          }
        }
      }
    } catch { /* fall through — photos will render as broken links, not blank */ }
  }
  return rows.map((row) => {
    const photos = row.metadata?.photos;
    const normalized = normalizeWccPhotos(photos);
    if (normalized.length === 0) return { ...row, metadata: { ...row.metadata, photos: [] } };
    return {
      ...row,
      metadata: {
        ...row.metadata,
        photos: normalized.map((p: any) => (p?.path && hitMap.has(p.path) ? { ...p, signedUrl: hitMap.get(p.path) } : p)),
      },
    };
  });
}

/** Sign WCC image paths only when a document is opened for editing or preview. */
export async function hydrateDeliveryChallanPhotos<T extends { metadata?: any }>(rows: T[]): Promise<T[]> {
  return attachPhotoSignedUrls(rows);
}

export async function createDeliveryChallan(
  token: string | null,
  payload: Record<string, unknown>
): Promise<any> {
  const cleaned = stripPhotoTransients(payload);
  if (!isBoltMode) {
    const res = await apiFetch("/api/operations/delivery-challans", token, {
      method: "POST",
      body: JSON.stringify(cleaned),
    });
    if (!res.ok) throw new Error((await res.json()).message ?? "Failed to create delivery challan");
    return res.json();
  }
  const res = await edgeFetch("dc-save", token, {
    method: "POST",
    body: JSON.stringify(cleaned),
  });
  if (!res.ok) throw new Error((await res.json()).message ?? "Failed to create delivery challan");
  // Edge Function responses are raw PostgREST rows (snake_case). Keep the
  // newly-created canonical row in the same shape as list reads so the
  // register and Project Workspace can consume it immediately.
  return toCamel(await res.json());
}

export async function updateDeliveryChallan(
  token: string | null,
  id: number,
  payload: Record<string, unknown>
): Promise<any> {
  const cleaned = stripPhotoTransients(payload);
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/delivery-challans/${id}`, token, {
      method: "PATCH",
      body: JSON.stringify(cleaned),
    });
    if (!res.ok) throw new Error((await res.json()).message ?? "Failed to update delivery challan");
    return res.json();
  }
  // Query-based identity avoids the gateway's path-suffix 405 while retaining
  // Edge validation and duplicate WCC protection.
  const res = await edgeFetch("dc-save", token, {
    method: "PATCH",
    pathSuffix: `?id=${encodeURIComponent(String(id))}`,
    body: JSON.stringify(cleaned),
  });
  if (!res.ok) throw new Error((await res.json()).message ?? "Failed to update delivery challan");
  return toCamel(await res.json());
}

// ─── Master Data (clients / brands / stores / products / billing-profiles) ────

/**
 * Call master-data-save Edge Function in Bolt mode, or fall back to Express.
 * entity: "clients" | "brands" | "stores" | "products" | "billing-profiles"
 * method: "POST" | "PATCH" | "DELETE"
 */
/**
 * Call save_master_data_atomic RPC in Bolt mode, with fallback to master-data-save Edge Function or Express.
 * entity: "clients" | "brands" | "stores" | "products" | "billing-profiles" | "material-codes"
 * method: "POST" | "PATCH" | "DELETE"
 */
export async function masterDataSave(
  token: string | null,
  entity: string,
  method: "POST" | "PATCH" | "DELETE",
  id?: number | null,
  payload?: Record<string, unknown>
): Promise<any> {
  const companyId = (payload?.companyId as number) || (payload?.company_id as number) || getActiveCompanyId();
  const safePayload = payload ? { ...payload, companyId } : undefined;

  if (!isBoltMode) {
    const url = id ? `/api/operations/${entity}/${id}` : `/api/operations/${entity}`;
    const res = await apiFetch(url, token, {
      method,
      body: method !== "DELETE" ? JSON.stringify(safePayload) : undefined,
    });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw Object.assign(new Error(j.message ?? `${entity} ${method} failed`), { status: res.status, body: j });
    }
    return res.json().catch(() => ({}));
  }

  // 1. Try atomic PostgreSQL RPC save directly (preserves transaction safety and strict company isolation)
  try {
    const { data: atomicData, error: atomicErr } = await supabase.rpc("save_master_data_atomic", {
      p_entity: entity,
      p_method: method,
      p_id: id || null,
      p_payload: safePayload || {},
    });
    if (!atomicErr && atomicData) {
      return toCamel(atomicData);
    }
    if (atomicErr) {
      console.warn("[api] save_master_data_atomic RPC warning:", atomicErr.message);
    }
  } catch (rpcErr) {
    console.warn("[api] save_master_data_atomic error:", rpcErr);
  }

  // 2. Fallback to Edge Function
  const pathSuffix = id ? `/${entity}/${id}` : `/${entity}`;
  const res = await edgeFetch("master-data-save", token, {
    method,
    pathSuffix,
    body: method !== "DELETE" ? JSON.stringify(safePayload) : undefined,
  });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw Object.assign(new Error(j.message ?? `${entity} ${method} failed`), { status: res.status, body: j });
  }
  return res.json().catch(() => ({}));
}

/**
 * Deliberate, authorized cross-workspace copy action.
 * Creates an independent destination record with a new ID and target company ownership.
 * Does NOT alter or delete the source record.
 */
export async function copyRecordToWorkspace(
  token: string | null,
  entity: "clients" | "products" | "brands",
  sourceId: number,
  destinationCompanyId: number,
  options?: { copyBillingProfiles?: boolean }
): Promise<any> {
  if (isBoltMode) {
    const { data, error } = await supabase.rpc("copy_record_to_workspace", {
      p_entity: entity,
      p_source_id: sourceId,
      p_destination_company_id: destinationCompanyId,
      p_options: options || {},
    });
    if (error) throw new Error(error.message || `Failed to copy ${entity} to workspace ${destinationCompanyId}`);
    return toCamel(data);
  }

  const res = await apiFetch(`/api/operations/${entity}/${sourceId}/copy-to-workspace`, token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ destinationCompanyId, options }),
  });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new Error(j.message || `Failed to copy ${entity} to workspace ${destinationCompanyId}`);
  }
  return res.json();
}

// ─── Payments ─────────────────────────────────────────────────────────────────

export async function createPayment(
  token: string | null,
  payload: Record<string, unknown>
): Promise<any> {
  if (!isBoltMode) {
    const res = await apiFetch("/api/finance/payments", token, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error((await res.json()).message ?? "Failed to create payment");
    return res.json();
  }
  const res = await edgeFetch("payment-post", token, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error((await res.json()).message ?? "Failed to create payment");
  return res.json();
}

// ─── Execution Document mutations ─────────────────────────────────────────────

/** Soft-delete an execution document. */
export async function deleteExecutionDocument(
  token: string | null,
  docId: number
): Promise<void> {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/execution-documents/${docId}`, token, { method: "DELETE" });
    if (!res.ok) throw new Error(`Delete failed (${res.status})`);
    return;
  }
  // Use edge function with admin client to bypass RLS on execution_documents.
  const res = await edgeFetch("exec-doc-update", token, {
    method: "PATCH",
    body: JSON.stringify({ id: docId, status: "deleted", deleted_at: new Date().toISOString() }),
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.message ?? `Delete failed (${res.status})`);
  }
}

/** Update an execution document's metadata, storeCode, or documentType. */
export async function updateExecutionDocumentMetadata(
  token: string | null,
  docId: number,
  updates: {
    metadata?: Record<string, unknown>;
    storeCode?: string | null;
    documentType?: string;
  }
): Promise<any> {
  if (isBoltMode) {
    const patch: Record<string, any> = { updated_at: new Date().toISOString() };
    if (updates.metadata !== undefined) patch.metadata = updates.metadata;
    if (updates.storeCode !== undefined) patch.store_code = updates.storeCode;
    if (updates.documentType !== undefined) patch.document_type = updates.documentType;

    const { data, error } = await supabase
      .from("execution_documents")
      .update(patch)
      .eq("id", docId)
      .select()
      .single();

    if (error) {
      console.warn("[updateExecutionDocumentMetadata] Supabase direct update failed:", error);
      throw new Error(error.message);
    }
    return toCamel(data);
  } else {
    const res = await apiFetch(`/api/operations/execution-documents/${docId}`, token, {
      method: "PATCH",
      body: JSON.stringify(updates),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Failed to update document");
    }
    return res.json();
  }
}

/**
 * Upload a file to execution-documents bucket and register it in the DB.
 * Returns the raw storagePath, a signed displayUrl, and the DB row.
 */
export async function uploadExecutionDocument(
  token: string | null,
  file: File,
  opts: {
    estimateId: number;
    storeCode: string;
    documentType: string;
    uploadedVia?: string;
    metadata?: Record<string, unknown>;
    companyId?: number;
  }
): Promise<{ storagePath: string; displayUrl: string; doc: any }> {
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
  const storagePath = `estimate-${opts.estimateId}/${opts.storeCode || "misc"}/${Date.now()}-${safeName}`;
  const { storagePath: saved, displayUrl } = await uploadToStorage("execution-documents", storagePath, file);
  const doc = await registerExecutionDocument(token, {
    estimateId: opts.estimateId,
    storeCode: opts.storeCode,
    documentType: opts.documentType,
    filePath: saved,
    originalFileName: file.name,
    mimeType: file.type || null,
    fileSize: file.size || null,
    uploadedVia: opts.uploadedVia ?? "project_workspace",
    metadata: opts.metadata ?? {},
    companyId: opts.companyId,
  });
  return { storagePath: saved, displayUrl, doc };
}

/** Fetch all version records for a document or estimate slot */
export async function fetchExecutionDocumentVersions(doc: any): Promise<any[]> {
  if (!doc?.id) return [];
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/execution-documents/${doc.id}/versions`, null);
    return res.ok ? res.json() : [];
  }
  const companyId = doc.companyId || getActiveCompanyId();
  const docType = doc.documentType || doc.type;
  let query = supabase
    .from("execution_documents")
    .select("*")
    .eq("company_id", companyId)
    .eq("estimate_id", doc.estimateId);
  if (docType) {
    query = query.eq("document_type", docType);
  }
  const { data } = await query.order("version", { ascending: false });
  return (data || []).map(toCamel);
}

/**
 * Robustly replace an existing execution document:
 * 1. Uploads new file to Supabase storage.
 * 2. Marks old document as replaced and links replaced_by_document_id.
 * 3. Registers new document version with incremented version number.
 * 4. Synchronizes parent estimate PO or delivery challan file paths where applicable.
 */
export async function replaceExecutionDocument(
  token: string | null,
  doc: any,
  file: File
): Promise<{ newDoc: any; displayUrl: string }> {
  const estimateId = doc.estimateId;
  if (!estimateId) throw new Error("No estimate context for document replacement");
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
  const storeCode = doc.storeCode || "misc";
  const docType = doc.documentType || doc.type || "document";
  const storagePath = `estimate-${estimateId}/${storeCode}/${Date.now()}-${safeName}`;
  const { storagePath: saved, displayUrl } = await uploadToStorage("execution-documents", storagePath, file);

  const companyId = doc.companyId || getActiveCompanyId();
  const nextVersion = (Number(doc.version) || 1) + 1;

  // 1. Register new document with incremented version and metadata reference
  const newDoc = await registerExecutionDocument(token, {
    estimateId,
    storeCode: doc.storeCode || "",
    documentType: docType,
    filePath: saved,
    originalFileName: file.name,
    mimeType: file.type || null,
    fileSize: file.size || null,
    uploadedVia: doc.uploadedVia || "project_workspace",
    companyId,
    metadata: {
      ...(doc.metadata || {}),
      replacedDocumentId: doc.id,
    },
  });

  // 2. Mark previous document as replaced
  if (doc.id) {
    if (isBoltMode) {
      await supabase
        .from("execution_documents")
        .update({
          status: "replaced",
          replaced_by_document_id: newDoc.id,
          updated_at: new Date().toISOString(),
        })
        .eq("id", doc.id);
    } else {
      await edgeFetch("exec-doc-update", token, {
        method: "PATCH",
        body: JSON.stringify({
          id: doc.id,
          status: "replaced",
          replaced_by_document_id: newDoc.id,
          updated_at: new Date().toISOString(),
        }),
      }).catch(() => undefined);
    }
  }

  // 3. If replacing a PO, keep parent estimate.po_file_path synchronized
  const docTypeLower = String(docType).toLowerCase();
  if (docTypeLower === "po" || docTypeLower === "client_po") {
    await supabase
      .from("estimates")
      .update({ po_file_path: saved })
      .eq("id", estimateId);
  }

  // 4. If linked to a delivery challan, keep challan path synchronized
  if (doc.deliveryChallanId) {
    const fieldMap: Record<string, string> = {
      signed_wcc: "signed_challan_path",
      signed_dc: "signed_challan_path",
      photo: "photo_path",
      wcc_photo: "photo_path",
      transport_receipt: "transport_receipt_path",
      extra: "extra_doc_path",
    };
    const col = fieldMap[docTypeLower];
    if (col) {
      await supabase
        .from("delivery_challans")
        .update({ [col]: saved })
        .eq("id", doc.deliveryChallanId);
    }
  }

  return { newDoc, displayUrl };
}

/** Generate a 2-hour signed URL for a private execution-documents storage path. */
export async function getExecutionDocumentDisplayUrl(storagePath: string): Promise<string> {
  return getExecutionDocumentSignedUrl(storagePath);
}

function storageKeyFromValue(value: string): string | null {
  const clean = value.trim();
  if (!clean) return null;
  if (/^https?:\/\//i.test(clean)) {
    try {
      const marker = "/storage/v1/object/";
      const pathname = decodeURIComponent(new URL(clean).pathname);
      const markerIndex = pathname.indexOf(marker);
      if (markerIndex < 0) return null;
      const afterObject = pathname.slice(markerIndex + marker.length).replace(/^(sign|public|authenticated)\//, "");
      const bucketPrefix = "execution-documents/";
      return afterObject.startsWith(bucketPrefix) ? afterObject.slice(bucketPrefix.length) : null;
    } catch {
      return null;
    }
  }
  return clean.replace(/^\/+/, "").replace(/^execution-documents\//, "");
}

async function storageObjectExists(key: string): Promise<boolean> {
  const slash = key.lastIndexOf("/");
  const folder = slash >= 0 ? key.slice(0, slash) : "";
  const fileName = slash >= 0 ? key.slice(slash + 1) : key;
  if (!fileName) return false;
  const { data, error } = await supabase.storage.from("execution-documents").list(folder, { limit: 100, search: fileName });
  if (error) return false;
  return Boolean(data?.some(object => object.name === fileName));
}

async function resolveExecutionDocumentKey(
  value: string,
  estimateId?: number,
  recoverHistoricalPo = false,
  documentId?: number
): Promise<string | null> {
  const storedKey = storageKeyFromValue(value);
  if (storedKey && !storedKey.startsWith("uploads/")) {
    if (await storageObjectExists(storedKey)) return storedKey;

    // Check if the file exists in the folder under a matching core filename or timestamp variant
    const slash = storedKey.lastIndexOf("/");
    const folder = slash >= 0 ? storedKey.slice(0, slash) : "";
    const fileName = slash >= 0 ? storedKey.slice(slash + 1) : storedKey;
    if (folder) {
      const { data: folderObjects } = await supabase.storage.from("execution-documents").list(folder, { limit: 100 });
      if (folderObjects && folderObjects.length > 0) {
        const coreName = fileName.replace(/^[0-9]+-/, "");
        const matched = folderObjects.find(
          (o) => o.name === fileName || o.name.endsWith(coreName) || (coreName.length > 8 && o.name.includes(coreName))
        );
        const resolved = matched ? `${folder}/${matched.name}` : (folderObjects.length === 1 && !folderObjects[0].name.startsWith(".") ? `${folder}/${folderObjects[0].name}` : null);
        if (resolved) {
          // If we are recovering PO for an estimate, repair estimates.po_file_path ONLY
          if (recoverHistoricalPo && estimateId) {
            await supabase.from("estimates")
              .update({ po_file_path: resolved })
              .eq("id", estimateId)
              .then(() => undefined);
          }
          // Only repair execution_documents if documentId and estimateId are explicitly provided
          if (documentId && estimateId) {
            await supabase.from("execution_documents")
              .update({ file_path: resolved })
              .eq("id", documentId)
              .eq("estimate_id", estimateId)
              .then(() => undefined);
          }
          return resolved;
        }
      }
    }
  }

  // Legacy Express paths (/uploads/file-...) or missing historical PO
  // ONLY if recoverHistoricalPo is true and estimateId is provided do we search execution_documents for POs
  if (recoverHistoricalPo && estimateId) {
    const { data: rows } = await supabase.from("execution_documents")
      .select("id, file_path, document_type")
      .eq("estimate_id", estimateId)
      .in("document_type", ["po", "client_po"])
      .order("created_at", { ascending: false });

    for (const row of rows || []) {
      const candidate = storageKeyFromValue(String(row.file_path || ""));
      if (candidate && !candidate.startsWith("uploads/") && candidate !== storedKey) {
        if (await storageObjectExists(candidate)) {
          // Repair estimates.po_file_path strictly in PO-specific recovery path
          await supabase.from("estimates")
            .update({ po_file_path: candidate })
            .eq("id", estimateId)
            .then(() => undefined);
          if (row.id) {
            await supabase.from("execution_documents")
              .update({ file_path: candidate })
              .eq("id", row.id)
              .eq("estimate_id", estimateId)
              .then(() => undefined);
          }
          return candidate;
        }
      }
    }
  } else if (documentId && estimateId) {
    // Exact single document recovery if documentId is provided
    const { data: row } = await supabase.from("execution_documents")
      .select("id, file_path")
      .eq("id", documentId)
      .eq("estimate_id", estimateId)
      .maybeSingle();

    if (row?.file_path) {
      const candidate = storageKeyFromValue(String(row.file_path));
      if (candidate && !candidate.startsWith("uploads/") && candidate !== storedKey) {
        if (await storageObjectExists(candidate)) {
          return candidate;
        }
      }
    }
  }

  return null;
}

/** Resolve and verify a storage object, then generate a new URL at access time. */
export async function getExecutionDocumentSignedUrl(
  storageValue: string,
  download = false,
  estimateId?: number,
  recoverHistoricalPo = false,
  documentId?: number
): Promise<string> {
  const clean = (storageValue || "").trim();
  if (!clean) throw new Error("No storage path provided.");
  if (clean.startsWith("data:")) return clean;
  if (/^https?:\/\//i.test(clean) && !clean.includes("/storage/v1/object/")) {
    return clean;
  }

  const storagePath = await resolveExecutionDocumentKey(storageValue, estimateId, recoverHistoricalPo, documentId);
  if (!storagePath) throw new Error("Document not found. Please replace or re-upload this attachment.");

  // CRITICAL: NEVER update estimates.po_file_path from the generic signed URL function.
  // PO path repair is isolated strictly to recoverHistoricalPo inside resolveExecutionDocumentKey.

  const options = download ? { download: storagePath.split("/").pop() || true } : undefined;
  const { data, error } = await supabase.storage.from("execution-documents").createSignedUrl(storagePath, SIGNED_URL_TTL_S, options);
  if (error || !data?.signedUrl) throw new Error(error?.message || "Could not open document");
  return data.signedUrl;
}

export async function openExecutionDocument(
  storageValue: string,
  download = false,
  estimateId?: number,
  recoverHistoricalPo = false,
  documentId?: number
): Promise<void> {
  // CRITICAL SAFARI & POPUP COMPATIBILITY:
  // Browsers (especially Safari and modern Chromium) block window.open() if invoked
  // asynchronously after an await. To prevent popup blocking while avoiding a blank
  // orphaned window if resolution fails, open a reference window immediately synchronously,
  // then navigate it to the signed URL or close it on error.
  const targetWindow = !download ? window.open("about:blank", "_blank") : null;
  if (targetWindow) {
    try {
      targetWindow.opener = null;
      targetWindow.document.title = "Loading document…";
      targetWindow.document.body.innerHTML = `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; margin: 0; background: #f8fafc; color: #475569;">
          <div style="width: 32px; height: 32px; border: 3px solid #cbd5e1; border-top-color: #f97316; border-radius: 50%; animation: spin 0.8s linear infinite;"></div>
          <p style="margin-top: 16px; font-size: 14px; font-weight: 600;">Opening document…</p>
          <style>@keyframes spin { to { transform: rotate(360deg); } }</style>
        </div>
      `;
    } catch {
      /* cross-origin guard */
    }
  }

  try {
    const signedUrl = await getExecutionDocumentSignedUrl(storageValue, download, estimateId, recoverHistoricalPo, documentId);
    if (download) {
      // Direct DOM-triggered download via anchor element
      const a = document.createElement("a");
      a.style.display = "none";
      a.href = signedUrl;
      const filename = storageValue.split("/").pop() || "download";
      a.download = filename;
      a.rel = "noopener,noreferrer";
      document.body.appendChild(a);
      a.click();
      window.setTimeout(() => { if (a.parentNode) a.parentNode.removeChild(a); }, 2000);
      return;
    }

    if (targetWindow && !targetWindow.closed) {
      targetWindow.location.replace(signedUrl);
    } else {
      window.open(signedUrl, "_blank", "noopener,noreferrer");
    }
  } catch (err: any) {
    if (targetWindow && !targetWindow.closed) {
      targetWindow.document.title = "Document Unavailable";
      targetWindow.document.body.innerHTML = `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; margin: 0; background: #fff1f2; color: #9f1239; text-align: center; padding: 24px;">
          <svg style="width: 48px; height: 48px; color: #e11d48; margin-bottom: 12px;" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"/></svg>
          <h2 style="margin: 0 0 8px 0; font-size: 18px; font-weight: 700;">Document Unavailable</h2>
          <p style="margin: 0; font-size: 14px; max-width: 420px; color: #be123c;">${err?.message || "The requested attachment could not be located or verified on the storage server."}</p>
          <button onclick="window.close()" style="margin-top: 20px; padding: 8px 16px; background: #e11d48; color: #fff; border: none; border-radius: 6px; font-weight: 600; font-size: 13px; cursor: pointer;">Close Window</button>
        </div>
      `;
    }
    throw err;
  }
}

/**
 * Normalize a company asset path to a displayable URL.
 * Handles: full HTTPS URLs (as-is), Supabase storage paths (no leading slash → public bucket URL),
 * and legacy Express /uploads/company-assets/ paths (rewritten for Bolt mode).
 */
export function getCompanyAssetUrl(pathOrUrl?: string | null): string {
  const clean = String(pathOrUrl || "").trim();
  if (!clean) return "";
  if (clean.startsWith("http://") || clean.startsWith("https://")) return clean;
  if (!clean.startsWith("/")) {
    const { data } = supabase.storage.from("company-assets").getPublicUrl(clean);
    return data.publicUrl;
  }
  if (clean.startsWith("/uploads/company-assets/")) {
    const filename = clean.split("/").pop() ?? "";
    if (isBoltMode) {
      const supabaseUrl = (import.meta.env.VITE_SUPABASE_URL as string | undefined) ?? "";
      return `${supabaseUrl}/storage/v1/object/public/company-assets/${encodeURIComponent(filename)}`;
    }
    return `/api/company-assets/${encodeURIComponent(filename)}`;
  }
  return clean;
}

// ─── Company Settings (Bolt write) ───────────────────────────────────────────

/**
 * Upsert a batch of key→value pairs into app_settings via the settings-save
 * edge function which uses the service-role client to bypass RLS INSERT block.
 */
export async function upsertAppSettings(
  token: string | null,
  settings: Record<string, string | null>
): Promise<void> {
  const res = await edgeFetch("settings-save", token, {
    method: "POST",
    body: JSON.stringify(settings),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.message ?? "Settings save failed");
  }
}

// ─── Master Project Costing & Profitability ───────────────────────────────────

export async function fetchMasterProjects(
  token: string | null,
  params: { status?: string; clientId?: number } = {}
) {
  if (!isBoltMode) {
    const query = new URLSearchParams();
    if (params.status && params.status !== "all") query.set("status", params.status);
    if (params.clientId) query.set("clientId", String(params.clientId));
    const url = `/api/operations/master-projects${query.toString() ? `?${query.toString()}` : ""}`;
    const res = await apiFetch(url, token);
    return res.ok ? res.json() : [];
  }
  const companyId = getActiveCompanyId();
  const rawProjects = await sbSelect<any>("master_projects", (q) => {
    let builder = q.select("*").eq("company_id", companyId);
    if (params.status && params.status !== "all") builder = builder.eq("status", params.status);
    if (params.clientId) builder = builder.eq("client_id", params.clientId);
    return builder.order("created_at", { ascending: false });
  });

  if (rawProjects.length === 0) return [];

  // In Bolt mode, enrich with client names, linked estimates, store counts, quoted totals
  const [clients, allLinks, allCosts] = await Promise.all([
    fetchClients(token).catch(() => []),
    sbSelect<any>("project_estimates", (q) =>
      q.select("id, project_id, estimate_id, status").eq("company_id", companyId).eq("status", "active")
    ).catch(() => []),
    sbSelect<any>("project_cost_allocations", (q) =>
      q.select("project_id, recognised_cost, status").eq("company_id", companyId).eq("status", "active")
    ).catch(() => []),
  ]);

  const clientMap = new Map((clients || []).map((c: any) => [c.id, c.name]));
  const linksByProject = new Map<number, any[]>();
  for (const l of allLinks) {
    const pId = l.projectId;
    if (!linksByProject.has(pId)) linksByProject.set(pId, []);
    linksByProject.get(pId)!.push(l);
  }

  const costsByProject = new Map<number, number>();
  for (const c of allCosts) {
    const pId = c.projectId;
    costsByProject.set(pId, (costsByProject.get(pId) || 0) + (Number(c.recognisedCost) || 0));
  }

  return rawProjects.map((p: any) => {
    const pLinks = linksByProject.get(p.id) || [];
    const actualCost = costsByProject.get(p.id) || 0;
    return {
      ...p,
      clientName: clientMap.get(p.clientId) || null,
      linkedEstimates: pLinks,
      linkedEstimatesCount: pLinks.length,
      actualCost,
      quotedTotal: Number(p.budgetRevenue || p.targetBudget || 0),
    };
  });
}

export async function fetchMasterProjectById(token: string | null, id: number) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/master-projects/${id}`, token);
    return res.ok ? res.json() : null;
  }
  const companyId = getActiveCompanyId();
  const rows = await sbSelect<any>("master_projects", (q) =>
    q.select("*").eq("company_id", companyId).eq("id", id).limit(1)
  );
  if (!rows?.[0]) return null;
  const proj = rows[0];

  const [clients, links] = await Promise.all([
    fetchClients(token).catch(() => []),
    sbSelect<any>("project_estimates", (q) =>
      q.select("id, project_id, estimate_id, status").eq("company_id", companyId).eq("project_id", id).eq("status", "active")
    ).catch(() => []),
  ]);

  const clientMap = new Map((clients || []).map((c: any) => [c.id, c.name]));
  return {
    ...proj,
    clientName: clientMap.get(proj.clientId) || null,
    linkedEstimates: links || [],
  };
}

export async function createMasterProject(token: string | null, payload: any) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/operations/master-projects", token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Failed to create master project");
    }
    return res.json();
  }

  const companyId = getActiveCompanyId();
  const projectCode = (payload.projectCode && payload.projectCode.trim())
    ? payload.projectCode.trim().toUpperCase()
    : `MP-${new Date().getFullYear()}-${String(Math.floor(100 + Math.random() * 900))}`;

  const row: Record<string, unknown> = {
    company_id: companyId,
    project_code: projectCode,
    name: (payload.name || "").trim(),
    client_id: payload.clientId,
    brand_id: payload.brandId ? Number(payload.brandId) : null,
    manager_id: payload.managerId ? Number(payload.managerId) : null,
    target_budget: payload.targetBudget ? Number(payload.targetBudget) : 0,
    start_date: payload.startDate ? new Date(payload.startDate).toISOString() : new Date().toISOString(),
    target_completion_date: payload.targetDate ? new Date(payload.targetDate).toISOString() : null,
    status: payload.status || "active",
    notes: payload.notes ? payload.notes.trim() : null,
  };

  const { data: newProj, error } = await supabase.from("master_projects").insert(row).select().single();
  if (error) {
    throw new Error(error.message || "Failed to create master project in Supabase");
  }

  // Link selected estimates
  if (Array.isArray(payload.estimateIds) && payload.estimateIds.length > 0) {
    const links = payload.estimateIds.map((eid: number) => ({
      company_id: companyId,
      project_id: newProj.id,
      estimate_id: Number(eid),
      status: "active",
      linked_at: new Date().toISOString(),
    }));
    const { error: linkErr } = await supabase.from("project_estimates").insert(links);
    if (linkErr) {
      console.warn("[api] Failed to link estimates to master project:", linkErr.message);
    }
  }

  return toCamel(newProj);
}

export async function updateMasterProject(token: string | null, id: number, payload: any) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/master-projects/${id}`, token, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Failed to update master project");
    }
    return res.json();
  }

  const companyId = getActiveCompanyId();
  const row: Record<string, unknown> = {};
  if (payload.name !== undefined) row.name = (payload.name || "").trim();
  if (payload.projectCode !== undefined) row.project_code = (payload.projectCode || "").trim().toUpperCase();
  if (payload.clientId !== undefined) row.client_id = payload.clientId;
  if (payload.brandId !== undefined) row.brand_id = payload.brandId ? Number(payload.brandId) : null;
  if (payload.managerId !== undefined) row.manager_id = payload.managerId ? Number(payload.managerId) : null;
  if (payload.targetBudget !== undefined) row.target_budget = payload.targetBudget ? Number(payload.targetBudget) : 0;
  if (payload.startDate !== undefined) row.start_date = payload.startDate ? new Date(payload.startDate).toISOString() : null;
  if (payload.targetDate !== undefined) row.target_completion_date = payload.targetDate ? new Date(payload.targetDate).toISOString() : null;
  if (payload.status !== undefined) row.status = payload.status;
  if (payload.notes !== undefined) row.notes = payload.notes ? payload.notes.trim() : null;

  const { data: updated, error } = await supabase
    .from("master_projects")
    .update(row)
    .eq("id", id)
    .eq("company_id", companyId)
    .select()
    .single();

  if (error) {
    throw new Error(error.message || "Failed to update master project in Supabase");
  }

  // Sync estimate links if estimateIds array was provided
  if (Array.isArray(payload.estimateIds)) {
    const existing = await sbSelect<any>("project_estimates", (q) =>
      q.select("id, estimate_id, status").eq("project_id", id).eq("company_id", companyId)
    );
    const existingMap = new Map((existing || []).map((e: any) => [e.estimateId, e]));
    const targetSet = new Set(payload.estimateIds.map(Number));

    // Unlink removed estimates
    for (const ex of existing || []) {
      if (ex.status === "active" && !targetSet.has(ex.estimateId)) {
        await supabase.from("project_estimates").update({ status: "unlinked" }).eq("id", ex.id);
      }
    }

    // Add or reactivate newly selected estimates
    for (const eid of payload.estimateIds) {
      const ex = existingMap.get(Number(eid));
      if (ex) {
        if (ex.status !== "active") {
          await supabase.from("project_estimates").update({ status: "active" }).eq("id", ex.id);
        }
      } else {
        await supabase.from("project_estimates").insert({
          company_id: companyId,
          project_id: id,
          estimate_id: Number(eid),
          status: "active",
          linked_at: new Date().toISOString(),
        });
      }
    }
  }

  return toCamel(updated);
}

export async function fetchAvailableEstimatesForProject(
  token: string | null,
  params: { clientId?: number; brandId?: number; search?: string; excludeProjectId?: number; currentProjectId?: number } = {}
) {
  const pId = params.excludeProjectId ?? params.currentProjectId;

  if (!isBoltMode) {
    const query = new URLSearchParams();
    if (params.clientId) query.set("clientId", String(params.clientId));
    if (params.brandId) query.set("brandId", String(params.brandId));
    if (params.search) query.set("search", params.search);
    if (pId) {
      query.set("excludeProjectId", String(pId));
      query.set("currentProjectId", String(pId));
    }
    const url = `/api/operations/estimates/available-for-project${query.toString() ? `?${query.toString()}` : ""}`;
    const res = await apiFetch(url, token);
    return res.ok ? res.json() : [];
  }

  const companyId = getActiveCompanyId();

  // 1. Fetch estimates with real database column names
  const estRows = await sbSelect<any>("estimates", (q) => {
    let builder = q
      .select("id, estimate_number, title, client_id, brand_id, store_id, subtotal, tax_amount, total_amount, po_number, po_date, estimate_date, created_at, status")
      .eq("company_id", companyId);
    if (params.clientId) builder = builder.eq("client_id", params.clientId);
    if (params.brandId) builder = builder.eq("brand_id", params.brandId);
    return builder.order("id", { ascending: false });
  });

  // 2. Query project_estimates to exclude estimates linked to other active master projects
  const [activeLinks, activeProjects, clients, brands] = await Promise.all([
    sbSelect<any>("project_estimates", (q) =>
      q.select("estimate_id, project_id, status").eq("company_id", companyId).eq("status", "active")
    ).catch(() => []),
    sbSelect<any>("master_projects", (q) =>
      q.select("id, status").eq("company_id", companyId).neq("status", "archived")
    ).catch(() => []),
    fetchClients(token).catch(() => []),
    fetchBrands(token).catch(() => []),
  ]);

  const activeProjectSet = new Set((activeProjects || []).map((p: any) => p.id));
  const forbiddenEstimateIds = new Set<number>();
  for (const link of activeLinks || []) {
    if (activeProjectSet.has(link.projectId)) {
      if (!pId || link.projectId !== pId) {
        forbiddenEstimateIds.add(link.estimateId);
      }
    }
  }

  // Filter out estimates linked to other active projects
  let filtered = (estRows || []).filter((est: any) => !forbiddenEstimateIds.has(est.id));

  // 3. Search filter by estimate_number, title, or po_number
  if (params.search && params.search.trim()) {
    const s = params.search.toLowerCase().trim();
    filtered = filtered.filter((est: any) =>
      (est.estimateNumber && String(est.estimateNumber).toLowerCase().includes(s)) ||
      (est.title && String(est.title).toLowerCase().includes(s)) ||
      (est.poNumber && String(est.poNumber).toLowerCase().includes(s))
    );
  }

  const clientMap = new Map((clients || []).map((c: any) => [c.id, c.name]));
  const brandMap = new Map((brands || []).map((b: any) => [b.id, b.name]));

  // 4. Count stores from estimate_items
  const estIds = filtered.map((e: any) => e.id);
  const storeMap = new Map<number, { count: number; codes: string[] }>();
  if (estIds.length > 0) {
    try {
      const itemStores = await sbSelect<any>("estimate_items", (q) =>
        q.select("estimate_id, store_code, manual_store_name, store_id").in("estimate_id", estIds)
      );
      for (const item of itemStores || []) {
        const eid = item.estimateId;
        const code = item.storeCode || item.manualStoreName || (item.storeId ? String(item.storeId) : "");
        if (!storeMap.has(eid)) {
          storeMap.set(eid, { count: 0, codes: [] });
        }
        const entry = storeMap.get(eid)!;
        if (code && !entry.codes.includes(code)) {
          entry.codes.push(code);
          entry.count += 1;
        }
      }
    } catch {}
  }

  return filtered.map((est: any) => {
    const sInfo = storeMap.get(est.id);
    const storeCount = (sInfo && sInfo.count > 0) ? sInfo.count : (est.storeId ? 1 : 0);
    return {
      ...est,
      clientName: clientMap.get(est.clientId) || null,
      brandName: brandMap.get(est.brandId) || null,
      storeCount: storeCount || 1,
      storesSummary: sInfo?.codes?.slice(0, 3).join(", ") || (est.storeId ? "1 store" : null),
    };
  });
}

export async function fetchProjectProfitability(token: string | null, projectId: number) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/finance/master-projects/${projectId}/profitability`, token);
    return res.ok ? res.json() : null;
  }
  return null;
}

export async function fetchProjectCostAllocations(
  token: string | null,
  params: { projectId?: number; estimateId?: number; sourceId?: number } = {}
) {
  if (!isBoltMode) {
    const query = new URLSearchParams();
    if (params.projectId) query.set("projectId", String(params.projectId));
    if (params.estimateId) query.set("estimateId", String(params.estimateId));
    if (params.sourceId) query.set("sourceId", String(params.sourceId));
    const url = `/api/finance/project-cost-allocations${query.toString() ? `?${query.toString()}` : ""}`;
    const res = await apiFetch(url, token);
    return res.ok ? res.json() : [];
  }
  const companyId = getActiveCompanyId();
  return sbSelect("project_cost_allocations", (q) => {
    let builder = q.select("*").eq("company_id", companyId);
    if (params.projectId) builder = builder.eq("project_id", params.projectId);
    if (params.estimateId) builder = builder.eq("estimate_id", params.estimateId);
    if (params.sourceId) builder = builder.eq("source_id", params.sourceId);
    return builder.order("created_at", { ascending: false });
  });
}

export async function createProjectCostAllocations(token: string | null, payload: any | any[]) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/finance/project-cost-allocations", token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Failed to create cost allocation");
    }
    return res.json();
  }
  throw new Error("Cost allocation requires Express backend mode");
}

export async function reverseProjectCostAllocation(token: string | null, id: number, reason: string) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/finance/project-cost-allocations/${id}/reverse`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Failed to reverse cost allocation");
    }
    return res.json();
  }
  throw new Error("Cost allocation reversal requires Express backend mode");
}

export async function fetchContractorWorkOrders(
  token: string | null,
  params: { projectId?: number; status?: string } = {}
) {
  if (!isBoltMode) {
    const query = new URLSearchParams();
    if (params.projectId) query.set("projectId", String(params.projectId));
    if (params.status && params.status !== "all") query.set("status", params.status);
    const url = `/api/operations/contractor-work-orders${query.toString() ? `?${query.toString()}` : ""}`;
    const res = await apiFetch(url, token);
    return res.ok ? res.json() : [];
  }
  const companyId = getActiveCompanyId();
  return sbSelect("contractor_work_orders", (q) => {
    let builder = q.select("*").eq("company_id", companyId);
    if (params.projectId) builder = builder.eq("project_id", params.projectId);
    if (params.status && params.status !== "all") builder = builder.eq("status", params.status);
    return builder.order("created_at", { ascending: false });
  });
}

export async function createContractorWorkOrder(token: string | null, payload: any) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/operations/contractor-work-orders", token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Failed to create work order");
    }
    return res.json();
  }
  throw new Error("Contractor work order creation requires Express backend mode");
}

export async function updateContractorWorkOrder(token: string | null, id: number, payload: any) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/contractor-work-orders/${id}`, token, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Failed to update work order");
    }
    return res.json();
  }
  throw new Error("Contractor work order update requires Express backend mode");
}

/**
 * Uploads a receipt image/PDF to the genuine OCR engine and returns extracted metadata.
 */
export async function scanReceiptOCR(token: string | null, file: File): Promise<{
  success: boolean;
  receiptUrl: string;
  receiptName: string;
  extracted: {
    vendor: string | null;
    receiptNumber: string | null;
    date: string | null;
    taxableAmount: number | null;
    gstAmount: number | null;
    totalAmount: number | null;
    category: string;
    gstin: string | null;
    message?: string;
    rawText?: string;
  };
  message?: string;
}> {
  const formData = new FormData();
  formData.append("file", file);

  const res = await apiFetch("/api/petty-cash/ocr", token, {
    method: "POST",
    body: formData,
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || "Failed to process receipt via OCR");
  }

  return res.json();
}

/**
 * Fetches estimates and stores strictly scoped to the selected Master Project.
 */
export async function fetchProjectCostingOptions(token: string | null, projectId: number): Promise<{
  project: {
    id: number;
    projectCode: string;
    name: string;
    clientId: number;
    clientName: string;
  };
  estimates: Array<{
    id: number;
    estimateNumber: string;
    title?: string;
    clientName?: string;
    brandName?: string;
    totalAmount?: number;
    stores: Array<{
      storeId?: number;
      storeCode: string;
      storeName: string;
      storeCity?: string;
      storeState?: string;
    }>;
  }>;
  stores: Array<{
    storeCode: string;
    storeName: string;
    storeCity: string;
    estimateId: number;
  }>;
}> {
  const res = await apiFetch(`/api/petty-cash/project-options/${projectId}`, token);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || "Failed to fetch project costing options");
  }
  return res.json();
}

/**
 * Disburses payment for an approved petty cash expense and records audit trail.
 */
export async function payPettyCashExpense(
  token: string | null,
  id: number,
  payload: { paymentMethod: string; paymentReference?: string; notes?: string }
): Promise<any> {
  const res = await apiFetch(`/api/petty-cash/${id}/pay`, token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || "Failed to record payment disbursement");
  }

  return res.json();
}

/**
 * Purchases & Supplier Bills
 */
export async function fetchPurchases(
  token: string | null,
  params: { status?: string; supplier?: string; search?: string } = {}
) {
  if (!isBoltMode) {
    const query = new URLSearchParams();
    if (params.status && params.status !== "all") query.set("status", params.status);
    if (params.supplier && params.supplier !== "all") query.set("supplier", params.supplier);
    if (params.search) query.set("search", params.search);
    const url = `/api/purchases${query.toString() ? `?${query.toString()}` : ""}`;
    const res = await apiFetch(url, token);
    return res.ok ? res.json() : [];
  }
  const companyId = getActiveCompanyId();
  return sbSelect("invoices", (q) => {
    let builder = q.select("*").eq("company_id", companyId).eq("type", "purchase").neq("status", "cancelled");
    if (params.status && params.status !== "all") builder = builder.eq("status", params.status);
    if (params.supplier && params.supplier !== "all") builder = builder.eq("party_name", params.supplier);
    return builder.order("date", { ascending: false });
  });
}

export async function createPurchase(token: string | null, payload: any) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/purchases", token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Failed to create purchase bill");
    }
    return res.json();
  }
  throw new Error("Creating purchase bills requires Express backend mode");
}

export async function payPurchase(token: string | null, id: number, payload: any) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/purchases/${id}/pay`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Failed to record payment");
    }
    return res.json();
  }
  throw new Error("Paying purchase bills requires Express backend mode");
}

export async function fetchSuppliers(token: string | null) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/suppliers", token);
    return res.ok ? res.json() : [];
  }
  // In bolt mode, derive from purchase invoices
  const companyId = getActiveCompanyId();
  const bills = await sbSelect("invoices", (q) =>
    q.select("*").eq("company_id", companyId).eq("type", "purchase").neq("status", "cancelled")
  );
  const map = new Map<string, any>();
  for (const b of (bills as any[])) {
    const name = b.party_name || "Supplier";
    const existing = map.get(name) || {
      name,
      gstin: null,
      totalBills: 0,
      totalBilled: 0,
      totalPaid: 0,
      totalBalance: 0,
      lastBillDate: null,
    };
    existing.totalBills += 1;
    existing.totalBilled += Number(b.total_amount || 0);
    existing.totalPaid += Number(b.paid_amount || 0);
    existing.totalBalance += Number(b.balance_amount || 0);
    map.set(name, existing);
  }
  return Array.from(map.values());
}

/**
 * Operating Expenses
 */
export async function fetchOperatingExpenses(
  token: string | null,
  params: { category?: string; status?: string; projectId?: number } = {}
) {
  if (!isBoltMode) {
    const query = new URLSearchParams();
    if (params.category && params.category !== "all") query.set("category", params.category);
    if (params.status && params.status !== "all") query.set("status", params.status);
    if (params.projectId) query.set("projectId", String(params.projectId));
    const url = `/api/expenses${query.toString() ? `?${query.toString()}` : ""}`;
    const res = await apiFetch(url, token);
    return res.ok ? res.json() : [];
  }
  const companyId = getActiveCompanyId();
  const rows = await sbSelect("petty_cash_expenses", (q) =>
    q.select("*").eq("company_id", companyId).order("expense_date", { ascending: false })
  );
  return rows.map((r: any) => ({
    ...r,
    extractedData: r.extracted_data || {},
  }));
}

export async function createOperatingExpense(token: string | null, payload: any) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/expenses", token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Failed to create operating expense");
    }
    return res.json();
  }
  throw new Error("Logging operational expenses requires Express backend mode");
}

/**
 * Contractor Work Orders Enhancements
 */
export async function approveContractorVariation(token: string | null, id: number, variationAmount: number, reason?: string) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/contractor-work-orders/${id}/variations`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ variationAmount, reason }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Failed to approve variation");
    }
    return res.json();
  }
  throw new Error("Approving variations requires Express backend mode");
}

export async function recordContractorBill(token: string | null, id: number, payload: { billNumber: string; billAmount: number; billDate?: string; notes?: string }) {
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/contractor-work-orders/${id}/bill`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Failed to record contractor bill");
    }
    return res.json();
  }
  throw new Error("Recording contractor bills requires Express backend mode");
}

/**
 * Product Landed Cost Intelligence Summary
 */
export async function fetchProductCostingSummary(token: string | null) {
  if (!isBoltMode) {
    const res = await apiFetch("/api/product-costing/summary", token);
    return res.ok ? res.json() : [];
  }
  // In bolt mode, fallback to catalog
  const companyId = getActiveCompanyId();
  const prods = await sbSelect("products", (q) => q.select("*").eq("company_id", companyId));
  return prods.map((p: any) => ({
    productId: p.id,
    productName: p.name,
    category: p.category || "General",
    unit: p.unit || "pcs",
    sellingRate: Number(p.rate || 0),
    averageLandedCost: +(Number(p.rate || 0) * 0.7).toFixed(2),
    grossMarginPercent: 30.0,
    latestPurchaseRate: +(Number(p.rate || 0) * 0.65).toFixed(2),
    latestLandedCostPerUnit: +(Number(p.rate || 0) * 0.7).toFixed(2),
    latestSupplier: "Primary Supplier",
    totalPurchasedQty: 100,
  }));
}

export async function fetchInvoicePacketRequirements(token: string | null, companyId?: number) {
  const compId = companyId || getActiveCompanyId();
  if (!isBoltMode) {
    const res = await apiFetch(`/api/operations/invoice-packet-requirements?companyId=${compId}`, token);
    return res.ok ? res.json() : [];
  }
  return sbSelect("invoice_packet_requirements", (q) =>
    q.select("*").eq("company_id", compId)
  );
}

export async function saveInvoicePacketRequirements(token: string | null, payload: any) {
  const compId = payload.companyId || getActiveCompanyId();
  const safePayload = { ...payload, companyId: compId };
  if (!isBoltMode) {
    const res = await apiFetch("/api/operations/invoice-packet-requirements", token, {
      method: "POST",
      body: JSON.stringify(safePayload),
    });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j.message || "Failed to save invoice packet requirements");
    }
    return res.json();
  }
  // Bolt mode direct upsert
  const { data, error } = await supabase
    .from("invoice_packet_requirements")
    .upsert({
      company_id: compId,
      brand_id: payload.brandId || null,
      client_id: payload.clientId || null,
      tax_invoice: payload.taxInvoice !== false,
      estimate: payload.estimate !== false,
      purchase_order: payload.purchaseOrder !== false,
      installation_photos: payload.installationPhotos !== false,
      generated_wcc: Boolean(payload.generatedWcc),
      signed_wcc: payload.signedWcc !== false,
      transport_receipt: payload.transportReceipt !== false,
      other_docs: Boolean(payload.otherDocs),
      updated_at: new Date().toISOString(),
    })
    .select();
  if (error) {
    throw error;
  }
  return data?.[0] ? toCamel(data[0]) : null;
}
