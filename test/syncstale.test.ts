import { describe, expect, it, vi } from "vitest";
import { DEFAULT_NOTIFICATION_CONFIG, dueNotifications, generateVapidKeys, type DueState } from "../src/push";
import { runScheduled } from "../src/index";
import { StubD1 } from "./d1stub";

const base: DueState = {
  localDate: "2026-01-02",
  localMinutes: 9 * 60,
  hasMeasurementToday: true,
  hasBreathingToday: true,
  battery: null,
  batteryAt: null,
  stress: null,
  sentToday: new Set(),
  lastLowBatteryAt: null,
  nowIso: "2026-01-02T17:00:00Z",
};
const types = (s: Partial<DueState>) => dueNotifications(DEFAULT_NOTIFICATION_CONFIG, { ...base, ...s }).map((d) => d.type);

describe("sync_stale alert", () => {
  it("fires once data is 12 hours old", () => {
    expect(types({ dataAgeHours: 12 })).toContain("sync_stale");
  });
  it("stays quiet when fresh, never synced, already sent, or at night", () => {
    expect(types({ dataAgeHours: 11.9 })).not.toContain("sync_stale");
    expect(types({ dataAgeHours: null })).not.toContain("sync_stale");
    expect(types({ dataAgeHours: 40, sentToday: new Set(["sync_stale" as const]) })).not.toContain("sync_stale");
    expect(types({ dataAgeHours: 40, localMinutes: 3 * 60 })).not.toContain("sync_stale");
    expect(types({ dataAgeHours: 40, localMinutes: 23 * 60 })).not.toContain("sync_stale");
  });
});

describe("sync_stale end to end through runScheduled", () => {
  it("reads the newest Apple Health sample from D1 and pushes", async () => {
    const db = new StubD1();
    const keys = await generateVapidKeys();
    const ua = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const p256dh = Buffer.from((await crypto.subtle.exportKey("raw", ua.publicKey)) as ArrayBuffer).toString("base64url");
    const env = { DB: db as never, OWNER_EMAIL: "o@example.com", ACCESS_MODE: "off", VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: "mailto:o@example.com" };
    db.table("push_subscriptions").push({ owner: "o@example.com", endpoint: "https://push.example.com/a", keys_json: JSON.stringify({ p256dh, auth: "AAAAAAAAAAAAAAAAAAAAAA" }) });
    db.table("health_samples").push({ owner: "o@example.com", source: "health_auto_export:x", start_at: "2026-01-01T00:00:00Z" });
    db.table("health_samples").push({ owner: "o@example.com", source: "strava", start_at: "2026-01-02T17:00:00Z" });
    // A future-stamped daily summary must not make a stalled feed look fresh.
    db.table("health_samples").push({ owner: "o@example.com", source: "health_auto_export:daily", start_at: "2026-01-02T23:00:00Z" });
    vi.useFakeTimers({ now: new Date("2026-01-02T18:00:00Z"), toFake: ["Date"] });
    try {
      const out = await runScheduled(env as never, (async () => new Response(null, { status: 201 })) as typeof fetch);
      expect(out.due).toContain("sync_stale");
    } finally {
      vi.useRealTimers();
    }
  });
});
