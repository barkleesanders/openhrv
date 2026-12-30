import { beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { StubD1 } from "./d1stub";
// @ts-expect-error Vite raw import; the project has no node types.
import toml from "../wrangler.toml?raw";

const TEAM = "team.example.com";
const AUD = "aud-main";
const OWNER = "o@example.com";
const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
let keys: CryptoKeyPair;
let other: CryptoKeyPair;

const env = (db = new StubD1()) => ({ DB: db as never, OWNER_EMAIL: OWNER, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD });
const gen = () =>
  crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, [
    "sign",
    "verify",
  ]) as Promise<CryptoKeyPair>;
async function jwt(claims: Record<string, unknown> = {}, signer = keys): Promise<string> {
  const body = `${enc({ alg: "RS256", kid: "k1" })}.${enc({ aud: [AUD], iss: `https://${TEAM}`, exp: Date.now() / 1000 + 600, email: OWNER, ...claims })}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signer.privateKey, new TextEncoder().encode(body));
  return `${body}.${Buffer.from(sig).toString("base64url")}`;
}

beforeAll(async () => {
  keys = await gen();
  other = await gen();
  const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1" };
  vi.stubGlobal("fetch", async () => Response.json({ keys: [jwk] }));
});

const PRIVATE = ["/api/export/data.json", "/api/export/data.csv", "/", "/api/notifications/log"];

describe("Access session is verified, default deny", () => {
  it("refuses data with no token, and with a spoofed identity header", async () => {
    for (const path of PRIVATE) {
      expect((await app.request(path, {}, env())).status, path).toBe(403);
      const spoof = { "cf-access-authenticated-user-email": OWNER };
      expect((await app.request(path, { headers: spoof }, env())).status, path).toBe(403);
    }
  });
  it("admits the owner by header or cookie", async () => {
    const t = await jwt();
    expect((await app.request("/api/export/data.json", { headers: { "cf-access-jwt-assertion": t } }, env())).status).toBe(200);
    expect((await app.request("/api/export/data.json", { headers: { cookie: `a=1; CF_Authorization=${t}` } }, env())).status).toBe(200);
  });
  it("refuses forged, expired, wrong-app, wrong-issuer and wrong-owner tokens", async () => {
    const bad = [
      await jwt({}, other),
      await jwt({ exp: Date.now() / 1000 - 1 }),
      await jwt({ aud: ["another-app"] }),
      await jwt({ iss: "https://evil.example.com" }),
      await jwt({ email: "someone@example.com" }),
    ];
    for (const t of bad) {
      expect((await app.request("/api/export/data.json", { headers: { "cf-access-jwt-assertion": t } }, env())).status).toBe(403);
    }
  });
  it("fails closed when the Access settings are missing", async () => {
    const t = await jwt();
    const bare = { DB: new StubD1() as never, OWNER_EMAIL: OWNER };
    expect((await app.request("/api/export/data.json", { headers: { "cf-access-jwt-assertion": t } }, bare)).status).toBe(403);
  });
  it("ships with verification on", () => {
    expect(toml).toMatch(/^ACCESS_AUD = "[0-9a-f]{64}"$/m);
    expect(toml).not.toMatch(/^\s*ACCESS_MODE/m);
  });
  it("export-xml ignores a spoofed identity header", async () => {
    const r = await app.request("/api/import/export-xml", { method: "POST", headers: { "cf-access-authenticated-user-email": OWNER }, body: "<Record/>" }, env());
    expect(r.status).toBe(401);
  });
});

describe("health-records import lanes need the import token", () => {
  const post = (path: string, token: string, db: StubD1) =>
    app.request(path, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ dob: "1990-01-02" }) }, env(db)); // made-up date, public-guard:allow
  it("401 without it, accepted with it", async () => {
    const db = new StubD1();
    db.table("settings").push({ owner: OWNER, key: "import_token", value_json: "right" });
    for (const path of ["/api/import/labs", "/api/import/settings/dob", "/api/import/settings/genetics", "/api/import/settings/family"]) {
      expect((await post(path, "wrong", db)).status, path).toBe(401);
    }
    expect((await post("/api/import/settings/dob", "right", db)).status).toBe(200);
  });
});
