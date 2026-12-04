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
/** Outcome with a reason for logs; the reason never contains the token itself. */
export type JwtCheck = { ok: true; claims: JwtClaims } | { ok: false; reason: string };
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
    const result = await this.check(token);
    return result.ok ? result.claims : undefined;
  }

  /** Like verify(), but says why a token was rejected (safe to log: no token material). */
  async check(token: string | undefined): Promise<JwtCheck> {
    const reject = (reason: string): JwtCheck => ({ ok: false, reason });
    if (!token) return reject("no token");
    if (token.length > MAX_TOKEN_LENGTH) return reject("token too long");
    const parts = token.split(".");
    if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) return reject("not a JWS compact token");
    const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
    let header: JwtClaims; let claims: JwtClaims;
    try { header = decodeJson(headerPart); claims = decodeJson(payloadPart); } catch { return reject("undecodable header or payload"); }
    if (header.alg !== "RS256") return reject(`unsupported alg ${JSON.stringify(header.alg)}`);
    if (typeof header.kid !== "string") return reject("missing kid");
    try {
      await this.refresh(false);
      if (!this.keys.has(header.kid)) await this.refresh(true);
    } catch { /* keep the previous keys; an unknown kid simply fails below */ }
    const key = this.keys.get(header.kid);
    if (!key) return reject("unknown signing key (kid)");
    const signed = Buffer.from(`${headerPart}.${payloadPart}`);
    if (!verify("RSA-SHA256", signed, key, Buffer.from(signaturePart, "base64url"))) return reject("bad signature");
    const seconds = Math.floor(this.now() / 1000);
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(this.options.audience)) return reject(`audience mismatch: aud=${JSON.stringify(claims.aud ?? null)}, scope=${JSON.stringify(claims.scope ?? null)}`);
    if (claims.iss !== this.options.issuer) return reject(`issuer mismatch: iss=${JSON.stringify(claims.iss ?? null)}`);
    if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_SECONDS <= seconds) return reject("expired or missing exp");
    if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf - CLOCK_SKEW_SECONDS > seconds)) return reject("not yet valid (nbf)");
    return { ok: true, claims };
  }
}
