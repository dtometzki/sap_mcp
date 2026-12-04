import { createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import { PublicError } from "@sap-notes/core";

/**
 * Cloudflare Access in front of the web app: every request that arrives under the
 * public hostname must carry a valid `Cf-Access-Jwt-Assertion`. The app checks the
 * token itself, so a missing or misconfigured Access policy cannot expose the vault
 * login, and a peer that reaches the origin directly cannot spoof the public Host.
 */
export interface PublicAccessConfig {
  /** e.g. https://notes.example.com — the only additional accepted Origin. */
  origin: string;
  /** Host header for that origin, e.g. notes.example.com. */
  host: string;
  /** e.g. https://team.cloudflareaccess.com — expected `iss`, source of the signing keys. */
  issuer: string;
  /** Application Audience (AUD) tag of the Access application. */
  audience: string;
}

const TEAM_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
const AUDIENCE = /^[A-Za-z0-9]{16,128}$/;
const MAX_TOKEN_LENGTH = 8192;
const CLOCK_SKEW_SECONDS = 60;
const KEYS_TTL_MS = 60 * 60_000;
const KEYS_MIN_REFRESH_MS = 30_000;

function fail(message: string): never { throw new PublicError(message); }

/** SAP_WEB_PUBLIC_ORIGIN/SAP_WEB_ACCESS_TEAM_DOMAIN/SAP_WEB_ACCESS_AUD; all or nothing. */
export function publicAccessFromEnv(env: NodeJS.ProcessEnv = process.env): PublicAccessConfig | undefined {
  const rawOrigin = env.SAP_WEB_PUBLIC_ORIGIN?.trim();
  const rawTeam = env.SAP_WEB_ACCESS_TEAM_DOMAIN?.trim();
  const rawAudience = env.SAP_WEB_ACCESS_AUD?.trim();
  if (!rawOrigin) {
    if (rawTeam || rawAudience) fail("SAP_WEB_ACCESS_TEAM_DOMAIN/SAP_WEB_ACCESS_AUD wirken nur zusammen mit SAP_WEB_PUBLIC_ORIGIN.");
    return undefined;
  }
  let url: URL;
  try { url = new URL(rawOrigin); } catch { fail("SAP_WEB_PUBLIC_ORIGIN muss eine URL wie https://notes.example.com sein."); }
  if (url.protocol !== "https:" || url.port !== "" || url.username || url.password || url.search || url.hash
    || (url.pathname !== "/" && url.pathname !== "") || rawOrigin.replace(/\/$/, "") !== url.origin) {
    fail("SAP_WEB_PUBLIC_ORIGIN muss genau https://<Hostname> sein (ohne Port, Pfad oder Parameter).");
  }
  if (!rawTeam || !rawAudience) fail("SAP_WEB_PUBLIC_ORIGIN verlangt SAP_WEB_ACCESS_TEAM_DOMAIN und SAP_WEB_ACCESS_AUD (Cloudflare Access).");
  const team = rawTeam.replace(/^https:\/\//, "").replace(/\/$/, "").toLowerCase();
  if (!TEAM_DOMAIN.test(team)) fail("SAP_WEB_ACCESS_TEAM_DOMAIN muss <team>.cloudflareaccess.com sein.");
  if (!AUDIENCE.test(rawAudience)) fail("SAP_WEB_ACCESS_AUD muss der AUD-Tag der Access-Application sein.");
  return { origin: url.origin, host: url.host, issuer: `https://${team}`, audience: rawAudience };
}

type FetchKeys = (url: string) => Promise<unknown>;

async function defaultFetchKeys(url: string): Promise<unknown> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`certs ${response.status}`);
  return response.json() as Promise<unknown>;
}

function decodeJson(part: string): Record<string, unknown> {
  const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
  return value as Record<string, unknown>;
}

export class AccessVerifier {
  private keys = new Map<string, KeyObject>();
  private loadedAt = 0;
  private loading: Promise<void> | undefined;

  constructor(
    private readonly config: Pick<PublicAccessConfig, "issuer" | "audience">,
    private readonly fetchKeys: FetchKeys = defaultFetchKeys,
    private readonly now: () => number = Date.now,
  ) {}

  private async refresh(force: boolean): Promise<void> {
    const age = this.now() - this.loadedAt;
    if (this.loadedAt !== 0 && (force ? age < KEYS_MIN_REFRESH_MS : age < KEYS_TTL_MS)) return;
    this.loading ??= (async () => {
      try {
        const body = await this.fetchKeys(`${this.config.issuer}/cdn-cgi/access/certs`) as { keys?: unknown };
        const next = new Map<string, KeyObject>();
        for (const jwk of Array.isArray(body.keys) ? body.keys as JsonWebKey[] : []) {
          if (jwk && jwk.kty === "RSA" && typeof jwk.kid === "string" && (jwk.use === undefined || jwk.use === "sig")) {
            try { next.set(jwk.kid, createPublicKey({ key: jwk, format: "jwk" })); } catch { /* skip unusable key */ }
          }
        }
        if (next.size > 0) this.keys = next;
        this.loadedAt = this.now();
      } finally { this.loading = undefined; }
    })();
    await this.loading;
  }

  /** True only for a correctly signed, current token for this application. */
  async verify(token: string | undefined): Promise<boolean> {
    if (!token || token.length > MAX_TOKEN_LENGTH) return false;
    const parts = token.split(".");
    if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) return false;
    const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
    let header: Record<string, unknown>; let claims: Record<string, unknown>;
    try { header = decodeJson(headerPart); claims = decodeJson(payloadPart); } catch { return false; }
    if (header.alg !== "RS256" || typeof header.kid !== "string") return false;
    try {
      await this.refresh(false);
      if (!this.keys.has(header.kid)) await this.refresh(true);
    } catch { /* keep the previous keys; an unknown kid simply fails below */ }
    const key = this.keys.get(header.kid);
    if (!key) return false;
    const signed = Buffer.from(`${headerPart}.${payloadPart}`);
    if (!verify("RSA-SHA256", signed, key, Buffer.from(signaturePart, "base64url"))) return false;
    const seconds = Math.floor(this.now() / 1000);
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(this.config.audience)) return false;
    if (claims.iss !== this.config.issuer) return false;
    if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_SECONDS <= seconds) return false;
    if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf - CLOCK_SKEW_SECONDS > seconds)) return false;
    return true;
  }
}
