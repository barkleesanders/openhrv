import { describe, expect, it } from "vitest";
import { app, type Env } from "../src/index";
import { StubD1 } from "./d1stub";

/**
 * Capped reads must keep the NEWEST rows. "ORDER BY x ASC LIMIT n" kept the
 * oldest n, so once health_samples outgrew 10,000 rows (or measurements
 * 1,000) the dashboard froze on an old day. Unordered "LIMIT 500" reads of
 * sleep and journal had the same problem. And hourly points must never use
 * up the cap that the daily rows behind healthDays() need.
 */
const OWNER = "o@example.com";

function makeEnv(): { env: Env; db: StubD1 } {
  const db = new StubD1();
  const env = { DB: db, OWNER_EMAIL: OWNER, ACCESS_MODE: "off", GIT_SHA: "test" } as unknown as Env;
  return { env, db };
}

const DAY_MS = 86_400_000;
const dateAt = (start: string, i: number): string =>
  new Date(Date.parse(`${start}T00:00:00Z`) + i * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string): number => Math.round((Date.parse(b) - Date.parse(a)) / DAY_MS);

let nextId = 1;

/** `count` hourly heart_rate points from `startIso`, tagged the way
 *  src/import.ts tags granularity-wave points. */
function seedHourlyHeartRate(db: StubD1, startIso: string, count: number) {
  const t0 = Date.parse(startIso);
  for (let i = 0; i < count; i++) {
    const at = new Date(t0 + i * 3_600_000).toISOString();
    db.table("health_samples").push({
      id: nextId++, owner: OWNER, type: "heart_rate", value: 60 + (i % 20), unit: "count/min",
      start_at: at, end_at: null, source: "health_auto_export:Watch",
      external_id: `Heart Rate:hourly:${at}:Watch`, meta_json: JSON.stringify({ granularity: "hourly" }),
    });
  }
}

/** One daily hrv_sdnn rollup per day from `first` to `last`; every day is
 *  50 ms except the last, which is `lastValue`. */
function seedDailySdnn(db: StubD1, first: string, last: string, lastValue: number) {
  const n = daysBetween(first, last);
  for (let i = 0; i <= n; i++) {
    const date = dateAt(first, i);
    db.table("health_samples").push({
      id: nextId++, owner: OWNER, type: "hrv_sdnn", value: i === n ? lastValue : 50, unit: "ms",
      start_at: `${date}T08:00:00Z`, end_at: `${date}T08:00:00Z`,
      source: "health_auto_export:Muse Apple Health", external_id: `HRV:${date}:Muse`, meta_json: "{}",
    });
  }
}

interface TodayJson {
  scoreAt: string | null;
  scoreSource: string | null;
  healthLatest: { date: string; sdnnMs: number } | null;
  healthCard: { date: string; sdnnMs: number } | null;
  sleepCard: { date: string; hours: number } | null;
}
const today = async (env: Env): Promise<TodayJson> =>
  (await (await app.request("/api/today", {}, env)).json()) as TodayJson;

describe("health_samples cap keeps the newest days", () => {
  it("10,200 hourly heart_rate rows from 2025-06-01: today scores 2026-07-31 at 20 ms", async () => {
    const { env, db } = makeEnv();
    seedHourlyHeartRate(db, "2025-06-01T00:00:00Z", 10_200);
    seedDailySdnn(db, "2025-06-01", "2026-07-31", 20);
    expect(db.table("health_samples").length).toBeGreaterThan(10_000);
    const j = await today(env);
    expect(j.scoreAt).toBe("2026-07-31");
    expect(j.scoreSource).toBe("health");
    expect(j.healthLatest?.date).toBe("2026-07-31");
    expect(j.healthLatest?.sdnnMs).toBe(20);
    expect(j.healthCard?.sdnnMs).toBe(20);
  });

  it("9,990 hourly rows plus 10 daily rollups (exactly the cap) gives the same newest day", async () => {
    const { env, db } = makeEnv();
    seedHourlyHeartRate(db, "2025-06-01T00:00:00Z", 9_990);
    seedDailySdnn(db, "2026-07-22", "2026-07-31", 20);
    expect(db.table("health_samples").length).toBe(10_000);
    const j = await today(env);
    expect(j.scoreAt).toBe("2026-07-31");
    expect(j.healthLatest?.sdnnMs).toBe(20);
  });

  it("hourly points newer than every daily rollup cannot push the daily rows out", async () => {
    const { env, db } = makeEnv();
    seedDailySdnn(db, "2026-07-01", "2026-07-31", 20);
    // 10,200 hourly points, all newer than the newest daily rollup: a plain
    // newest-first cap of 10,000 would hold nothing but hourly rows.
    seedHourlyHeartRate(db, "2026-08-01T00:00:00Z", 10_200);
    const j = await today(env);
    expect(j.scoreAt).toBe("2026-07-31");
    expect(j.healthLatest?.sdnnMs).toBe(20);
  });
});

/** `count` daily RR measurements, one a day, the last one on `last`. */
function seedMeasurements(db: StubD1, last: string, count: number) {
  const first = dateAt(last, -(count - 1));
  for (let i = 0; i < count; i++) {
    const date = dateAt(first, i);
    db.table("measurements").push({
      id: i + 1, owner: OWNER, taken_at: `${date}T15:00:00Z`, source: "manual",
      mean_hr_bpm: 60, rmssd_ms: 40 + (i % 7), sdnn_ms: 50, pnn50_pct: 20, baevsky_si: 120, lf_hf_ratio: 1.5,
    });
  }
}

describe("measurements cap keeps the newest days", () => {
  it("1,005 daily measurements ending 2026-10-01: today scores 2026-10-01", async () => {
    const { env, db } = makeEnv();
    seedMeasurements(db, "2026-10-01", 1_005);
    const j = await today(env);
    expect(j.scoreAt).toBe("2026-10-01");
    expect(j.scoreSource).toBe("measurement");
  });

  it("the scores trend ends on the newest day", async () => {
    const { env, db } = makeEnv();
    seedMeasurements(db, "2026-10-01", 1_005);
    const j = (await (await app.request("/api/scores", {}, env)).json()) as {
      battery: { trend: Array<{ at: string }> };
    };
    expect(j.battery.trend.at(-1)?.at).toBe("2026-10-01");
  });

  it("the Lab series still runs oldest first and ends on the newest day", async () => {
    const { env, db } = makeEnv();
    seedMeasurements(db, "2026-10-01", 1_005);
    const j = (await (await app.request("/api/lab", {}, env)).json()) as { days: Array<{ date: string; rmssd: number | null }> };
    const dates = j.days.filter((d) => d.rmssd !== null).map((d) => d.date);
    expect(dates).toHaveLength(1_000);
    expect(dates.at(-1)).toBe("2026-10-01");
    expect(dates[0]).toBe(dateAt("2026-10-01", -999));
    expect([...dates].sort()).toEqual(dates);
  });
});

describe("unordered sleep and journal caps keep the newest rows", () => {
  it("600 nights of sleep: the sleep card shows the newest night", async () => {
    const { env, db } = makeEnv();
    const last = "2026-10-01";
    for (let i = 599; i >= 0; i--) {
      const date = dateAt(last, -i);
      db.table("sleep").push({
        id: 600 - i, owner: OWNER, start_at: `${dateAt(date, -1)}T23:00:00Z`, end_at: `${date}T06:30:00Z`,
        duration_s: (i === 0 ? 6 : 8) * 3600, source: "health_auto_export", stages_json: "{}",
      });
    }
    const j = await today(env);
    expect(j.sleepCard?.date).toBe(last);
    expect(j.sleepCard?.hours).toBe(6);
    const lab = (await (await app.request("/api/lab", {}, env)).json()) as { days: Array<{ date: string; sleepHours: number | null }> };
    expect(lab.days.find((d) => d.date === last)?.sleepHours).toBe(6);
  });

  it("600 journal entries: tags from the newest entries reach Impact and the Lab", async () => {
    const { env, db } = makeEnv();
    const last = "2026-10-01";
    for (let i = 599; i >= 0; i--) {
      const date = dateAt(last, -i);
      db.table("journal").push({
        id: 600 - i, owner: OWNER, created_at: `${date}T20:00:00Z`, body: "note", mood: 6,
        tags_json: JSON.stringify(i < 10 ? ["late"] : ["early"]),
      });
    }
    const impact = (await (await app.request("/api/impact", {}, env)).json()) as { impacts: Array<{ factor: string }> };
    expect(impact.impacts.map((f) => f.factor)).toContain("tag: late");
    const lab = (await (await app.request("/api/lab", {}, env)).json()) as { days: Array<{ date: string; tags: string[] }> };
    expect(lab.days.find((d) => d.date === last)?.tags).toContain("late");
  });
});

describe("Lab step counts", () => {
  it("2,100 daily step totals plus hourly points: the newest daily total survives, hourly never counts", async () => {
    const { env, db } = makeEnv();
    const last = "2026-10-01";
    for (let i = 2_099; i >= 0; i--) {
      const date = dateAt(last, -i);
      db.table("health_samples").push({
        id: nextId++, owner: OWNER, type: "step_count", value: i === 0 ? 4321 : 8000, unit: "count",
        start_at: `${date}T12:00:00Z`, end_at: null, source: "health_auto_export:Watch",
        external_id: `Step Count:${date}:Watch`, meta_json: "{}",
      });
    }
    for (let h = 0; h < 24 * 30; h++) {
      const at = new Date(Date.parse(`${dateAt(last, -29)}T00:00:00Z`) + h * 3_600_000).toISOString();
      db.table("health_samples").push({
        id: nextId++, owner: OWNER, type: "step_count", value: 300, unit: "count",
        start_at: at, end_at: null, source: "health_auto_export:Watch",
        external_id: `Step Count:hourly:${at}:Watch`, meta_json: JSON.stringify({ granularity: "hourly" }),
      });
    }
    const lab = (await (await app.request("/api/lab", {}, env)).json()) as { days: Array<{ date: string; steps: number | null }> };
    const stepDays = lab.days.filter((d) => d.steps !== null);
    expect(stepDays).toHaveLength(2_000);
    expect(stepDays.at(-1)).toEqual(expect.objectContaining({ date: last, steps: 4321 }));
  });
});
