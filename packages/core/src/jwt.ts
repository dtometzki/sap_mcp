import { createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";

/**
 * Verification of RS256-signed JWTs against a JSON Web Key Set, shared by the web app
 * (Cloudflare Access) and the HTTP MCP server (OAuth access tokens, e.g. Keycloak).
 * Only RS256 is accepted; `alg: none`, HMAC and other algorithms always fail.
 */
export interface JwtVerifierOptions {
  /** Expected `iss` claim, compared exactly. */
  issuer: string;
  /** Required entry of the `aud` claim (string or array). */
  audience: string;
  /** URL of the JWKS document (keys of the issuer). */
  jwksUrl: string;
}

export type JwtClaims = Record<string, unknown>;
export type FetchJwks = (url: string) => Promise<unknown>;

const MAX_TOKEN_LENGTH = 8192;
const CLOCK_SKEW_SECONDS = 60;
const KEYS_TTL_MS = 60 * 60_000;
const KEYS_MIN_REFRESH_MS = 30_000;

async function defaultFetchJwks(url: string): Promise<unknown> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`jwks ${response.status}`);
  return response.json() as Promise<unknown>;
}

function decodeJson(part: string): JwtClaims {
  const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
  return value as JwtClaims;
}

export class JwtVerifier {
  private keys = new Map<string, KeyObject>();
  private loadedAt = 0;
  private loading: Promise<void> | undefined;

  constructor(
    private readonly options: JwtVerifierOptions,
    private readonly fetchJwks: FetchJwks = defaultFetchJwks,
    private readonly now: () => number = Date.now,
  ) {}

  private async refresh(force: boolean): Promise<void> {
    const age = this.now() - this.loadedAt;
    if (this.loadedAt !== 0 && (force ? age < KEYS_MIN_REFRESH_MS : age < KEYS_TTL_MS)) return;
    this.loading ??= (async () => {
      try {
        const body = await this.fetchJwks(this.options.jwksUrl) as { keys?: unknown };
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

  /** The claims of a correctly signed, current token for this audience; otherwise undefined. */
  async verify(token: string | undefined): Promise<JwtClaims | undefined> {
    if (!token || token.length > MAX_TOKEN_LENGTH) return undefined;
    const parts = token.split(".");
    if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) return undefined;
    const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
    let header: JwtClaims; let claims: JwtClaims;
    try { header = decodeJson(headerPart); claims = decodeJson(payloadPart); } catch { return undefined; }
    if (header.alg !== "RS256" || typeof header.kid !== "string") return undefined;
    try {
      await this.refresh(false);
      if (!this.keys.has(header.kid)) await this.refresh(true);
    } catch { /* keep the previous keys; an unknown kid simply fails below */ }
    const key = this.keys.get(header.kid);
    if (!key) return undefined;
    const signed = Buffer.from(`${headerPart}.${payloadPart}`);
    if (!verify("RSA-SHA256", signed, key, Buffer.from(signaturePart, "base64url"))) return undefined;
    const seconds = Math.floor(this.now() / 1000);
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(this.options.audience)) return undefined;
    if (claims.iss !== this.options.issuer) return undefined;
    if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_SECONDS <= seconds) return undefined;
    if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf - CLOCK_SKEW_SECONDS > seconds)) return undefined;
    return claims;
  }
}
