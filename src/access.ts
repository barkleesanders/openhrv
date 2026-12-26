/** Cloudflare Access JWT verification (RS256, team certs). The app never
 *  trusts a bare identity header: Access bypass paths and any hostname that is
 *  not behind Access pass client-supplied headers straight through. */
export interface AccessConfig {
  teamDomain: string;
  aud: string;
}
export interface AccessClaims {
  aud?: string | string[];
  iss?: string;
  exp?: number;
  nbf?: number;
  email?: string;
  common_name?: string;
}
type Jwk = JsonWebKey & { kid?: string };

const CERT_TTL_MS = 3600_000;
const certCache = new Map<string, { at: number; keys: Jwk[] }>();

const b64url = (s: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0));
const part = <T>(s: string): T => JSON.parse(new TextDecoder().decode(b64url(s))) as T;

async function certs(teamDomain: string, kid: string, fetchImpl: typeof fetch): Promise<Jwk[]> {
  const hit = certCache.get(teamDomain);
  const age = hit ? Date.now() - hit.at : Infinity;
  // Refetch on expiry, or on an unknown key id (rotation), at most once a minute.
  if (hit && age < CERT_TTL_MS && (hit.keys.some((k) => k.kid === kid) || age < 60_000)) return hit.keys;
  const res = await fetchImpl(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`access certs HTTP ${res.status}`);
  const keys = ((await res.json()) as { keys?: Jwk[] }).keys ?? [];
  certCache.set(teamDomain, { at: Date.now(), keys });
  return keys;
}

/** Claims of a genuine, unexpired token for this application, else null. */
export async function verifyAccessJwt(token: string, cfg: AccessConfig, fetchImpl: typeof fetch = fetch): Promise<AccessClaims | null> {
  try {
    const [h, p, sig] = token.split(".");
    if (!h || !p || !sig || !cfg.aud || !cfg.teamDomain) return null;
    const header = part<{ alg?: string; kid?: string }>(h);
    if (header.alg !== "RS256" || !header.kid) return null;
    const jwk = (await certs(cfg.teamDomain, header.kid, fetchImpl)).find((k) => k.kid === header.kid);
    if (!jwk) return null;
    const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const key = await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["verify"]);
    const signed = new TextEncoder().encode(`${h}.${p}`);
    if (!(await crypto.subtle.verify(algorithm, key, b64url(sig), signed))) return null;
    const claims = part<AccessClaims>(p);
    const now = Date.now() / 1000;
    const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!auds.includes(cfg.aud) || claims.iss !== `https://${cfg.teamDomain}`) return null;
    if (typeof claims.exp !== "number" || claims.exp <= now) return null;
    if (typeof claims.nbf === "number" && claims.nbf > now + 60) return null;
    return claims;
  } catch {
    return null;
  }
}
