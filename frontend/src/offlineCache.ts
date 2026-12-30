// Offline cache for curated river data.
//
// We cache 3 pieces of data per river ID, keyed by ID:
//   1. River meta (name, class, hazards, put-in, take-out, USGS gauge ID, …)
//   2. Polyline GeoJSON (the curated river line + mile geometry)
//   3. POIs (rapids, campsites, hazards from /osm-poi — curated or OSM)
//
// Strategy: NETWORK-FIRST with EXPLICIT-WRITE caching.
//   - Every normal viewer fetch goes straight to the network.
//   - We DO NOT auto-populate the offline cache. The user must explicitly
//     hit "Download offline map" on a river to save the bundle — that flow
//     lives behind the $5 IAP paywall (the download button only renders on
//     the river-detail page, which is reached only after unlocking the run).
//   - On any later network failure we *read* from cache and serve that. If
//     the user never explicitly downloaded, there is no cache to read.
//
// We DO NOT cache USGS flow data — it's live by definition and a stale flow
// reading is dangerous. The river-detail screen falls back to "Flow data
// unavailable offline" when the network is down.

import AsyncStorage from "@react-native-async-storage/async-storage";
import { API } from "./theme";
// Static, in-bundle curated data. This is the source of truth for the
// rivers list, polylines, POIs, helpful_info, and cfs_thresholds — so the
// app works fully offline for everything except live USGS CFS readings.
// The network fetchers below ONLY hit the API for the live `flow` field,
// then merge it on top of the bundled river meta.
import { CURATED_BUNDLE } from "./curatedData";

const META_PREFIX = "@riverright:offline:meta:";
const POLY_PREFIX = "@riverright:offline:poly:";
const POIS_PREFIX = "@riverright:offline:pois:";
const TS_PREFIX = "@riverright:offline:ts:";
const FEATURED_KEY = "@riverright:offline:featured";

// ─── Low-level read/write ──────────────────────────────────────────────────
async function setJson(key: string, value: unknown) {
  try {
    await AsyncStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore — best-effort cache
  }
}
async function getJson<T>(key: string): Promise<T | null> {
  try {
    const raw = await AsyncStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

// ─── Network-first with cache fallback helpers ─────────────────────────────
export type RiverMeta = {
  id: string;
  name: string;
  state: string;
  class_rating: string;
  type: string;
  description: string;
  hazards: string[];
  put_in: { name: string; lat: number; lon: number };
  take_out: { name: string; lat: number; lon: number };
  usgs_site_id: string;
  // Optional list of USGS gauge site IDs whose CFS values should be
  // SUMMED into the live flow reading — used by rivers below a
  // confluence where a single gauge isn't representative (e.g. the
  // Main Salmon below the MFS mouth). When present, this takes
  // precedence over `usgs_site_id`. All IDs must publish parameterCd
  // 00060 (streamflow in ft^3/s). Gauge height is not shown when
  // summing because it can't be added meaningfully across gauges.
  usgs_site_ids?: string[];
  image: string;
  points_of_interest?: string[];
};

export type RiverMetaResponse = {
  river: RiverMeta;
  flow:
    | {
        cfs: number | null;
        gauge_height_ft: number | null;
        status: string;
        label: string;
        updated_at?: string;
      }
    | null;
};

/** Options for the fetch helpers below. */
export type FetchOpts = {
  /** When true, write the successful response to the offline cache. Default
   *  is `false` — viewer fetches do NOT pollute the offline cache. Only the
   *  explicit "Download offline map" flow passes `true`. */
  writeCache?: boolean;
};

// ─── Client-side flow classification ───────────────────────────────────────
// Ported from backend `classify_flow` so the app can compute flow status
// fully offline (well, given a live CFS reading from USGS). Returns the
// same {status, label} shape the rest of the UI already expects.
function classifyFlow(
  cfs: number | null,
  thresholds?: {
    low_threshold?: number;
    normal_threshold?: number;
    high_threshold?: number;
    // Optional 5th-bucket boundary. If present, flows above this value
    // are reported as "Very high" (danger color) instead of just "High".
    // Rivers without it fall back to the original 4-bucket classifier.
    very_high_threshold?: number;
  } | null
): { status: string; label: string } {
  if (cfs === null || cfs === undefined) return { status: "unknown", label: "No data" };
  if (thresholds) {
    const {
      low_threshold: lo,
      normal_threshold: nm,
      high_threshold: hi,
      very_high_threshold: vh,
    } = thresholds;
    if (typeof lo === "number" && typeof nm === "number" && typeof hi === "number") {
      if (cfs < lo) return { status: "low", label: "Very low" };
      if (cfs < nm) return { status: "info", label: "Low" };
      if (cfs < hi) return { status: "safe", label: "Normal" };
      if (typeof vh === "number") {
        if (cfs < vh) return { status: "warning", label: "High" };
        return { status: "danger", label: "Very high" };
      }
      return { status: "warning", label: "High" };
    }
  }
  if (cfs < 100) return { status: "low", label: "Low" };
  if (cfs < 1500) return { status: "safe", label: "Runnable" };
  if (cfs < 8000) return { status: "warning", label: "High" };
  return { status: "danger", label: "Flood" };
}

/** Fetch live CFS + gauge height directly from USGS public IV API. No
 *  backend dependency. Returns null if the network call fails. */
/** Fetch live streamflow from USGS's public Instantaneous Values (IV)
 *  service. Accepts a single site ID (string) OR an array of IDs whose
 *  CFS readings should be SUMMED — used for rivers whose live reading is
 *  a below-confluence total (see RiverMeta.usgs_site_ids). When summing,
 *  we only report CFS; gauge height is nulled since two gauges have
 *  different datum references and can't be summed meaningfully. */
async function fetchUsgsLiveFlow(siteIds: string | string[] | null | undefined): Promise<{
  cfs: number | null;
  gauge_height_ft: number | null;
  updated_at?: string;
} | null> {
  if (!siteIds) return null;
  const ids = Array.isArray(siteIds) ? siteIds : [siteIds];
  if (ids.length === 0) return null;
  const summing = ids.length > 1;

  // React Native's fetch has NO built-in timeout — if USGS stalls (which
  // happens on flaky cell service, LTE handoff, or transient DNS blips),
  // the request hangs forever and the caller eventually surfaces a stale
  // "no data" flow. Wrap fetch in an AbortController with an 8-second
  // budget, and try up to twice: the first attempt catches most quick
  // hiccups, and a fresh AbortController per attempt guarantees we
  // don't hold a dead connection.
  // USGS Water Data OGC API — "latest-continuous" returns only the most
  // recent reading per site + parameter (one small feature each).
  const url =
    "https://api.waterdata.usgs.gov/ogcapi/v0/collections/latest-continuous/items" +
    `?monitoring_location_id=${encodeURIComponent(ids.map((s) => `USGS-${s}`).join(","))}` +
    "&parameter_code=00060,00065&skipGeometry=true&f=json";
  const fetchWithTimeout = async (): Promise<Response | null> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      return await fetch(url, { signal: ctrl.signal });
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    let r = await fetchWithTimeout();
    if (!r || !r.ok) {
      // Short pause, then one retry — bounces past transient network
      // errors (5xx, mid-flight drops, TLS renegotiation stalls).
      await new Promise((res) => setTimeout(res, 400));
      r = await fetchWithTimeout();
    }
    if (!r || !r.ok) return null;
    const j = await r.json();
    const features: any[] = j?.features || [];
    // Per-site accumulators keyed by USGS site code.
    const cfsBySite: Record<string, number> = {};
    let gaugeFt: number | null = null;
    let updatedAt: string | undefined;
    for (const f of features) {
      const p = f?.properties;
      const varCode = p?.parameter_code;
      const siteCode = String(p?.monitoring_location_id || "").replace(/^USGS-/, "");
      // `value` is null when the gauge is reporting but the reading is
      // withheld (e.g. ice-affected in winter).
      const raw = parseFloat(p?.value);
      const v = Number.isFinite(raw) && raw > -999998 ? raw : null;
      const t = p?.time;
      if (varCode === "00060" && siteCode && v !== null) {
        cfsBySite[siteCode] = v;
        if (t) updatedAt = t;
      } else if (varCode === "00065" && !summing) {
        // Only surface gauge height for single-gauge rivers.
        gaugeFt = v;
        if (t && !updatedAt) updatedAt = t;
      }
    }
    // Combine CFS: if we're summing, ALL requested gauges must have
    // reported a value; a partial reading (one gauge offline) is
    // reported as null so we don't display a misleading low number.
    let cfs: number | null;
    if (summing) {
      const readings = ids.map((id) => cfsBySite[id]);
      cfs = readings.every((v) => typeof v === "number") ? readings.reduce((a, b) => a + b, 0) : null;
    } else {
      cfs = cfsBySite[ids[0]] ?? null;
    }
    return { cfs, gauge_height_ft: gaugeFt, updated_at: updatedAt };
  } catch {
    return null;
  }
}

/** Fetch river meta + live flow. River meta + CFS thresholds come from the
 *  in-bundle curated data (no network needed). Live CFS/gauge height comes
 *  directly from USGS's public IV API — bypasses our backend entirely so
 *  the standalone app works without any hosted infrastructure. */
export async function fetchRiverWithCache(
  id: string,
  _opts: FetchOpts = {}
): Promise<RiverMetaResponse> {
  const run = CURATED_BUNDLE?.runs?.[id];
  const bundledRiver: RiverMeta | null = run?.river || null;
  const thresholds = run?.cfs_thresholds || null;

  if (!bundledRiver) {
    // No bundled entry — last resort: previously cached meta
    const cached = await getJson<RiverMeta>(META_PREFIX + id);
    if (cached) return { river: cached, flow: null };
    throw new Error(`No bundled or cached data for river ${id}`);
  }

  // Hit USGS directly for the live reading. Multi-station rivers pass
  // an array of gauge IDs whose CFS values are summed; single-station
  // rivers fall through to the legacy scalar id.
  const live = await fetchUsgsLiveFlow(
    (bundledRiver as any).usgs_site_ids || bundledRiver.usgs_site_id
  );
  if (!live) {
    return { river: bundledRiver, flow: null };
  }
  const cls = classifyFlow(live.cfs, thresholds);
  const flow: any = {
    cfs: live.cfs,
    gauge_height_ft: live.gauge_height_ft,
    updated_at: live.updated_at,
    status: cls.status,
    label: cls.label,
  };
  // Surface the curated thresholds + attribution to the UI (used by the
  // flow-status info modal on the river detail screen).
  if (thresholds) {
    flow.thresholds = {
      low_threshold: thresholds.low_threshold,
      normal_threshold: thresholds.normal_threshold,
      high_threshold: thresholds.high_threshold,
      // Optional 5th-bucket boundary — only set on rivers whose curated
      // thresholds file declares one (Middle Fork Salmon as of now).
      very_high_threshold: thresholds.very_high_threshold,
    };
    if (thresholds.datasource_attribution) {
      flow.datasource_attribution = thresholds.datasource_attribution;
    }
  }
  return { river: bundledRiver, flow };
}

/** Bundled river meta, synchronously — lets screens render immediately
 *  while the live flow request is still in flight. */
export function getBundledRiver(id: string): RiverMeta | null {
  return CURATED_BUNDLE?.runs?.[id]?.river || null;
}

/** Curated polyline. Reads from the in-bundle data — no network. */
export async function fetchPolylineWithCache(
  id: string,
  _opts: FetchOpts = {}
): Promise<any | null> {
  return CURATED_BUNDLE?.runs?.[id]?.polyline ?? null;
}

/** Curated POIs. Reads from the in-bundle data — no network. */
export async function fetchPoisWithCache(
  id: string,
  _opts: FetchOpts = {}
): Promise<any> {
  const run = CURATED_BUNDLE?.runs?.[id];
  if (!run) return { pois: [], source: "none", count: 0 };
  return {
    pois: run.pois || [],
    source: run.poi_source || "curated",
    count: run.poi_count ?? (run.pois?.length || 0),
  };
}

/** Curated private-land overlay GeoJSON, or null when the river doesn't
 *  carry one. Reads from the in-bundle data — no network. */
export function getPrivateLandForRiver(id: string): any | null {
  return CURATED_BUNDLE?.runs?.[id]?.private_land ?? null;
}

/** Legend label for the private-land overlay on a given river. Defaults
 *  to "Private land" (used for ranch/BLM inholdings on Main Salmon), but
 *  a curated run can override it — Desolation/Gray uses "Reservation
 *  land" for the Uintah and Ouray Indian Reservation, for example. */
export function getPrivateLandLabelForRiver(id: string): string {
  return (
    CURATED_BUNDLE?.runs?.[id]?.private_land_label || "Private land"
  );
}

/** Featured-rivers list — always from the in-bundle data. */
export async function fetchFeaturedWithCache(): Promise<{ rivers: any[] }> {
  return { rivers: CURATED_BUNDLE?.featured || [] };
}

// ─── Inspection / management ───────────────────────────────────────────────

/** Returns true when meta + polyline are both cached (POIs optional). */
export async function hasOfflineBundle(id: string): Promise<boolean> {
  const [meta, poly] = await Promise.all([
    getJson<RiverMeta>(META_PREFIX + id),
    getJson<any>(POLY_PREFIX + id),
  ]);
  return !!meta && !!poly;
}

/** When was this river last cached? Returns null if never. */
export async function getCacheTimestamp(id: string): Promise<number | null> {
  return await getJson<number>(TS_PREFIX + id);
}

/** Explicit "save offline" — called by the Download offline-map flow.
 *  Writes meta + polyline + POIs to disk so they are available without
 *  network. Behind the $5 paywall by virtue of where the trigger lives. */
export async function saveRiverOfflineBundle(id: string): Promise<void> {
  await Promise.allSettled([
    fetchRiverWithCache(id, { writeCache: true }),
    fetchPolylineWithCache(id, { writeCache: true }),
    fetchPoisWithCache(id, { writeCache: true }),
  ]);
}

/** Explicit "wipe offline" — called when the user deletes an offline map.
 *  Removes meta + poly + POIs + timestamp. (Tiles are handled separately by
 *  `deleteOfflineTiles` in tileDownloader.) */
export async function deleteRiverOfflineBundle(id: string): Promise<void> {
  await Promise.allSettled([
    AsyncStorage.removeItem(META_PREFIX + id),
    AsyncStorage.removeItem(POLY_PREFIX + id),
    AsyncStorage.removeItem(POIS_PREFIX + id),
    AsyncStorage.removeItem(TS_PREFIX + id),
  ]);
}
