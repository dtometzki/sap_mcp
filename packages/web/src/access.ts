import { JwtVerifier, PublicError, type FetchJwks } from "@sap-notes/core";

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

/** Cloudflare Access token check: the team's keys, the application's AUD tag. */
export class AccessVerifier {
  private readonly jwt: JwtVerifier;

  constructor(config: Pick<PublicAccessConfig, "issuer" | "audience">, fetchKeys?: FetchJwks, now?: () => number) {
    this.jwt = new JwtVerifier({ ...config, jwksUrl: `${config.issuer}/cdn-cgi/access/certs` }, fetchKeys, now);
  }

  /** True only for a correctly signed, current token for this application. */
  async verify(token: string | undefined): Promise<boolean> {
    return (await this.jwt.verify(token)) !== undefined;
  }
}
