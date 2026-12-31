import { describe, expect, it } from "vitest";
import { parseExportXml, parseHealthAutoExport, parseShortcutJson } from "../src/import";
import { app, type Env } from "../src/index";
import { StubD1 } from "./d1stub";

const OWNER = "owner@example.com";
const TOKEN = "test-import-token";
const STEPS = { samples: [{ type: "step_count", value: 8000, unit: "count", date: "2026-12-30T00:00:00-08:00" }] };

function makeEnv(): { env: Env; db: StubD1 } {
  const db = new StubD1();
  db.table("settings").push({ owner: OWNER, key: "import_token", value_json: TOKEN });
  const env = { DB: db, OWNER_EMAIL: OWNER, ACCESS_MODE: "off", GIT_SHA: "test" } as unknown as Env;
  return { env, db };
}
const post = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
  body: JSON.stringify(body),
});

describe("parseShortcutJson external_id", () => {
  it("gives a dated sample a stable id that repeats across posts", () => {
    const a = parseShortcutJson(STEPS);
    const b = parseShortcutJson(JSON.parse(JSON.stringify(STEPS)));
    expect(a[0].external_id).toBeTruthy();
    expect(a[0].external_id).toBe(b[0].external_id);
  });

  it("treats a numeric string value the same as the number", () => {
    const s = parseShortcutJson({ samples: [{ type: "step_count", value: "8000", date: "2026-12-30T00:00:00-08:00" }] });
    expect(s[0].external_id).toBe(parseShortcutJson(STEPS)[0].external_id);
  });

  it("gives a different id when type, date, end or value differs", () => {
    const base = { type: "step_count", value: 8000, unit: "count", date: "2026-12-30T00:00:00-08:00" };
    const ids = parseShortcutJson({
      samples: [
        base,
        { ...base, type: "active_energy" },
        { ...base, date: "2026-12-31T00:00:00-08:00" },
        { ...base, end: "2026-12-30T23:59:00-08:00" },
        { ...base, value: 8001 },
      ],
    }).map((s) => s.external_id);
    expect(new Set(ids).size).toBe(5);
    expect(ids.every((id) => typeof id === "string")).toBe(true);
  });

  it("accepts start in place of date", () => {
    const s = parseShortcutJson({ samples: [{ type: "heart_rate", value: 61, start: "2026-12-30T07:00:00Z" }] });
    expect(s[0].start_at).toBe("2026-12-30T07:00:00Z");
    expect(s[0].external_id).toBeTruthy();
  });

  it("keeps external_id null for a sample with no date", () => {
    const s = parseShortcutJson({ samples: [{ type: "step_count", value: 8000, unit: "count" }] });
    expect(s[0].external_id).toBeNull();
  });

  it("gives the flat form stable ids when it carries a date", () => {
    const body = { steps: 8000, resting_hr_bpm: 57, date: "2026-12-30T00:00:00-08:00" };
    const a = parseShortcutJson(body);
    const b = parseShortcutJson({ ...body });
    expect(a.map((s) => s.external_id)).toEqual(b.map((s) => s.external_id));
    expect(a[0].external_id).not.toBe(a[1].external_id);
    expect(a.every((s) => typeof s.external_id === "string")).toBe(true);
  });

  it("keeps the flat form's external_id null with no date", () => {
    const s = parseShortcutJson({ steps: 8000, resting_hr_bpm: 57 });
    expect(s.map((x) => x.external_id)).toEqual([null, null]);
  });
});

describe("other import ids are unchanged", () => {
  it("Health Auto Export ids keep their format, also through the Shortcut metrics shape", () => {
    const doc = {
      data: {
        metrics: [{ name: "heart_rate_variability", units: "ms", data: [{ qty: 62.5, date: "2026-11-03 07:00:00 -0800", source: "Watch" }] }],
        workouts: [{ name: "Run", start: "2026-11-03 12:00:00 -0800", duration: 1800 }],
      },
    };
    expect(parseHealthAutoExport(doc).map((s) => s.external_id)).toEqual([
      "heart_rate_variability:2026-11-03 07:00:00 -0800:Watch",
      "workout:2026-11-03 12:00:00 -0800:Run",
    ]);
    expect(parseShortcutJson(doc.data)[0].external_id).toBe("heart_rate_variability:2026-11-03 07:00:00 -0800:Watch");
  });

  it("export.xml ids keep their format", () => {
    const xml = `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="iPhone" unit="count" value="8123" startDate="2026-11-03 00:00:00 -0800" endDate="2026-11-03 23:59:00 -0800"/>`;
    expect(parseExportXml(xml)[0].external_id).toBe("HKQuantityTypeIdentifierStepCount:2026-11-03 00:00:00 -0800:8123");
  });
});

describe("POST /api/import/shortcut", () => {
  const stepRows = (db: StubD1) => db.table("health_samples").filter((r) => r.type === "step_count");

  it("stores a repeated post once, so the day stays at 8000 steps", async () => {
    const { env, db } = makeEnv();
    const inserted: number[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await app.request("/api/import/shortcut", post(STEPS), env);
      expect(r.status).toBe(200);
      const j = (await r.json()) as { ok: boolean; received: number; inserted: number };
      expect(j.ok).toBe(true);
      expect(j.received).toBe(1);
      inserted.push(j.inserted);
    }
    expect(inserted).toEqual([1, 0, 0]);
    expect(stepRows(db)).toHaveLength(1);
    expect(stepRows(db).reduce((a, r) => a + Number(r.value), 0)).toBe(8000);
  });

  it("keeps samples that differ, and stores undated samples every time as before", async () => {
    const { env, db } = makeEnv();
    await app.request("/api/import/shortcut", post(STEPS), env);
    const other = { samples: [{ type: "step_count", value: 9000, unit: "count", date: "2026-12-30T00:00:00-08:00" }] };
    const r = (await (await app.request("/api/import/shortcut", post(other), env)).json()) as { inserted: number };
    expect(r.inserted).toBe(1);
    const undated = { samples: [{ type: "step_count", value: 100, unit: "count" }] };
    await app.request("/api/import/shortcut", post(undated), env);
    await app.request("/api/import/shortcut", post(undated), env);
    expect(stepRows(db)).toHaveLength(4);
  });

  it("dedupes the flat form when it carries a date", async () => {
    const { env, db } = makeEnv();
    const body = { steps: 8000, date: "2026-12-30T00:00:00-08:00" };
    const first = (await (await app.request("/api/import/shortcut", post(body), env)).json()) as { inserted: number };
    const again = (await (await app.request("/api/import/shortcut", post(body), env)).json()) as { inserted: number };
    expect([first.inserted, again.inserted]).toEqual([1, 0]);
    expect(db.table("health_samples").filter((r) => r.type === "steps")).toHaveLength(1);
  });
});
