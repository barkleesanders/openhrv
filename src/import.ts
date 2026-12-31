/** OpenHRV — health-data import parsers (pure functions, unit-tested).
 *  Every parser emits NormalizedSample rows for the one normalized store,
 *  with source attribution preserved. */

export interface NormalizedSample {
  type: string;
  value: number | null;
  unit: string;
  start_at: string;
  end_at: string | null;
  source: string;
  external_id: string | null;
  meta: Record<string, unknown>;
}

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

/** The real Health Auto Export app sends its own metric names
 *  ("heart_rate_variability", "blood_oxygen_saturation", ...). Map them
 *  onto OpenHRV's canonical sample types \u2014 without this, HAE-app data
 *  lands under raw names that no gauge, chart or category ever reads
 *  (found by the 2026-11-04 production sweep). external_id keeps the RAW
 *  name, so dedup keys of already-synced rows never change. */
const HAE_NAME_MAP: Record<string, string> = {
  heart_rate_variability: "hrv_sdnn",
  blood_oxygen_saturation: "spo2",
  basal_energy_burned: "basal_energy",
  walking_running_distance: "distance_walking_running",
};

/** Health Auto Export app JSON: { data: { metrics: [...], workouts: [...] } }
 *  (also accepts the metrics at top level). */
export function parseHealthAutoExport(root: unknown, source = "health_auto_export"): NormalizedSample[] {
  const out: NormalizedSample[] = [];
  const doc = (root as { data?: unknown })?.data ?? root;
  const metrics = (doc as { metrics?: unknown[] })?.metrics ?? [];
  for (const m of metrics as Array<Record<string, unknown>>) {
    const name = String(m.name ?? "unknown");
    const units = String(m.units ?? "");
    for (const pt of (m.data as Array<Record<string, unknown>>) ?? []) {
      const date = String(pt.date ?? new Date().toISOString());
      const meta: Record<string, unknown> = {};
      for (const k of ["value", "stage", "sleepStart", "sleepEnd", "inBedStart", "inBedEnd", "source", "stages"]) {
        if (pt[k] !== undefined) meta[k] = pt[k];
      }
      // Granularity wave: hourly points carry granularity:"hourly". Their
      // external_id gets an "hourly:" segment so a daily rollup and an
      // hourly point can never collide, while DAILY ids keep the exact
      // legacy format — existing rows keep deduping (no duplicate flood
      // on the first hourly sync).
      const hourly = pt.granularity === "hourly";
      if (hourly) meta.granularity = "hourly";
      out.push({
        type: HAE_NAME_MAP[name] ?? name,
        value: num(pt.qty),
        unit: units,
        start_at: date,
        end_at: typeof pt.sleepEnd === "string" ? pt.sleepEnd : null,
        source: typeof pt.source === "string" ? `${source}:${pt.source}` : source,
        external_id: hourly
          ? `${name}:hourly:${date}:${String(pt.source ?? "")}`
          : `${name}:${date}:${String(pt.source ?? "")}`,
        meta,
      });
    }
  }
  const workouts = (doc as { workouts?: unknown[] })?.workouts ?? [];
  for (const w of workouts as Array<Record<string, unknown>>) {
    const start = String(w.start ?? new Date().toISOString());
    out.push({
      type: "workout",
      value: num(w.duration),
      unit: "s",
      start_at: start,
      end_at: typeof w.end === "string" ? w.end : null,
      source,
      external_id: `workout:${start}:${String(w.name ?? "")}`,
      meta: {
        name: w.name ?? null,
        activeEnergy: w.activeEnergyBurned ?? null,
        distance: w.distance ?? null,
        avgHeartRate: (w.heartRateData as { avg?: number } | undefined)?.avg ?? null,
        maxHeartRate: (w.heartRateData as { max?: number } | undefined)?.max ?? null,
      },
    });
  }
  return out;
}

/** Stable dedupe key for an iOS Shortcut sample. The unique index on
 *  health_samples only covers rows with an external_id, so without this a
 *  Shortcut that re-posts the same day stores it again and the day's total
 *  doubles. Built from type, date, end and value, so samples that differ in
 *  any of them stay separate. JSON keeps the parts unambiguous even when a
 *  type or date contains a colon. */
function shortcutExternalId(type: string, date: string, end: string | null, value: number | null): string {
  return `shortcut:${JSON.stringify([type, date, end, value])}`;
}

/** iOS Shortcuts payload: flexible —
 *  { samples: [{type, value, unit, date}] } | { metrics: [...] } (HAE shape) |
 *  flat { hrv_sdnn_ms: 62, resting_hr_bpm: 58, sleep_hours: 7.4, date?: ISO }. */
export function parseShortcutJson(root: unknown): NormalizedSample[] {
  const doc = root as Record<string, unknown>;
  if (Array.isArray(doc.samples)) {
    return (doc.samples as Array<Record<string, unknown>>).map((s) => {
      const type = String(s.type ?? "sample");
      const value = num(s.value);
      const given = s.date ?? s.start;
      const start_at = String(given ?? new Date().toISOString());
      const end_at = typeof s.end === "string" ? s.end : null;
      // No date in the payload means start_at is "now": leave external_id
      // null, as before, rather than invent a key that never repeats.
      const dated = given !== undefined && given !== null && start_at !== "";
      return {
        type,
        value,
        unit: String(s.unit ?? ""),
        start_at,
        end_at,
        source: "shortcut",
        external_id: dated ? shortcutExternalId(type, start_at, end_at, value) : null,
        meta: (s.meta as Record<string, unknown>) ?? {},
      };
    });
  }
  if (Array.isArray(doc.metrics)) return parseHealthAutoExport(root, "shortcut");
  const dated = typeof doc.date === "string" && doc.date !== "";
  const date = typeof doc.date === "string" ? doc.date : new Date().toISOString();
  const units: Record<string, string> = {
    hrv_sdnn_ms: "ms", resting_hr_bpm: "bpm", heart_rate_bpm: "bpm",
    sleep_hours: "h", steps: "count", spo2_pct: "%", respiratory_rate: "br/min",
  };
  const out: NormalizedSample[] = [];
  for (const [k, v] of Object.entries(doc)) {
    const n = num(v);
    if (n !== null && k !== "date") {
      out.push({
        type: k,
        value: n,
        unit: units[k] ?? "",
        start_at: date,
        end_at: null,
        source: "shortcut",
        external_id: dated ? shortcutExternalId(k, date, null, n) : null,
        meta: {},
      });
    }
  }
  return out;
}

const HK_TYPE_MAP: Record<string, string> = {
  HKQuantityTypeIdentifierHeartRateVariabilitySDNN: "hrv_sdnn",
  HKQuantityTypeIdentifierHeartRate: "heart_rate",
  HKQuantityTypeIdentifierRestingHeartRate: "resting_heart_rate",
  HKQuantityTypeIdentifierBloodPressureSystolic: "blood_pressure_systolic",
  HKQuantityTypeIdentifierBloodPressureDiastolic: "blood_pressure_diastolic",
  HKQuantityTypeIdentifierOxygenSaturation: "spo2",
  HKQuantityTypeIdentifierRespiratoryRate: "respiratory_rate",
  HKQuantityTypeIdentifierStepCount: "step_count",
  HKQuantityTypeIdentifierActiveEnergyBurned: "active_energy",
  HKQuantityTypeIdentifierBasalEnergyBurned: "basal_energy",
  HKQuantityTypeIdentifierDistanceWalkingRunning: "distance_walking_running",
  HKQuantityTypeIdentifierBodyMass: "body_mass",
  HKCategoryTypeIdentifierSleepAnalysis: "sleep_analysis",
  HKCategoryTypeIdentifierMindfulSession: "mindful_session",
};

/** Metres per unit for the distance units Apple Health writes. The chart
 *  unit for distance_walking_running is "m", so km and mi are converted. */
const DISTANCE_TO_M: Record<string, number> = { km: 1000, mi: 1609.344 };

/** Bring an export.xml value onto the canonical unit of its sample type.
 *  Apple writes oxygen saturation as a fraction (value="0.97" unit="%"),
 *  while every other lane stores percent (97), so fractions are scaled to
 *  percent; values already above 1 are percent and stay as they are.
 *  Rounded to 6 decimals so 0.97 becomes exactly 97, not 97.00000000000001. */
function toCanonicalUnit(type: string, value: number | null, unit: string): { value: number | null; unit: string } {
  if (value === null) return { value, unit };
  const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
  if (type === "spo2" && value <= 1) return { value: round6(value * 100), unit: "%" };
  if (type === "distance_walking_running" && DISTANCE_TO_M[unit] !== undefined) {
    return { value: round6(value * DISTANCE_TO_M[unit]), unit: "m" };
  }
  return { value, unit };
}

function attr(tag: string, name: string): string | null {
  const m = tag.match(new RegExp(`${name}="([^"]*)"`));
  return m ? m[1] : null;
}

/** Apple Health export.xml — Record elements (regex extraction; capped). */
export function parseExportXml(xml: string, source = "apple_health", cap = 5000): NormalizedSample[] {
  const out: NormalizedSample[] = [];
  const re = /<Record\b[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null && out.length < cap) {
    const tag = m[0];
    const rawType = attr(tag, "type") ?? "";
    const type = HK_TYPE_MAP[rawType] ?? rawType.replace(/^HK(Quantity|Category)TypeIdentifier/, "").toLowerCase();
    const start = attr(tag, "startDate");
    if (!start) continue;
    // external_id below keeps the RAW value attribute, so rows imported
    // before this unit normalisation still deduplicate.
    const { value, unit } = toCanonicalUnit(type, num(attr(tag, "value")), attr(tag, "unit") ?? "");
    out.push({
      type,
      value,
      unit,
      start_at: start.replace(" ", "T"),
      end_at: (attr(tag, "endDate") ?? "").replace(" ", "T") || null,
      source: `${source}:${attr(tag, "sourceName") ?? ""}`,
      external_id: `${rawType}:${start}:${attr(tag, "value") ?? ""}`,
      meta: {},
    });
  }
  return out;
}
