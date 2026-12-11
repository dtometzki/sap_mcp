import {
  applicationEnvDirectories,
  isEntrypoint,
  JwtVerifier,
  loadDotEnv,
  PublicError,
  safeErrorMessage,
  type JwtCheck,
  type JwtClaims,
} from "@sap-notes/core";
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIPv4 } from "node:net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer, createSapContext, type SapContext } from "./tools.js";

/**
 * Remote MCP over Streamable HTTP as an OAuth 2 resource server. An external
 * authorization server (e.g. Keycloak) issues the access tokens; this server only
 * verifies them and publishes the Protected Resource Metadata (RFC 9728) so that
 * MCP clients can find the authorization server. Every MCP request needs a valid,
 * RS256-signed bearer token for this resource — there is no unauthenticated mode.
 *
 * For clients that can only send a fixed header (no OAuth flow, e.g. Grok), static API
 * keys can be enabled. The server stores only their SHA-256 hashes; a matching key is
 * accepted as a bearer token instead of a JWT and needs no realm role.
 */

export const MCP_PATH = "/mcp";
const PRM_PATH = "/.well-known/oauth-protected-resource";
const MAX_BODY = 1024 * 1024;

export interface McpHttpConfig {
  /** Bind address (one concrete IPv4 address). */
  host: string;
  port: number;
  /** Public origin, e.g. https://mcp.example.com. */
  publicOrigin: string;
  /** Host header of the public origin. */
  publicHost: string;
  /** Resource identifier = MCP endpoint URL, e.g. https://mcp.example.com/mcp. */
  resource: string;
  issuer: string;
  audience: string;
  jwksUrl: string;
  /** Optional realm role every token must carry (Keycloak realm_access.roles). */
  requiredRole?: string;
  /** Optional scopes advertised in the metadata. */
  scopes: string[];
  /** SHA-256 hashes (32 bytes each) of accepted static API keys; empty = disabled. */
  apiKeyHashes: Buffer[];
}

/** SHA-256 of an API key as it is configured in SAP_MCP_API_KEY_SHA256. */
export function apiKeyHash(key: string): Buffer {
  return createHash("sha256").update(key, "utf8").digest();
}

/** Constant-time comparison against every configured hash (no early exit). */
export function matchesApiKey(token: string, hashes: readonly Buffer[]): boolean {
  if (hashes.length === 0) return false;
  const candidate = apiKeyHash(token);
  let match = false;
  for (const hash of hashes) match = timingSafeEqual(candidate, hash) || match;
  return match;
}

function fail(message: string): never { throw new PublicError(message); }

function httpsUrl(name: string, raw: string | undefined, allowPath: boolean): URL {
  if (!raw) fail(`${name} ist für den HTTP-MCP-Server erforderlich.`);
  let url: URL;
  try { url = new URL(raw); } catch { fail(`${name} muss eine https-URL sein.`); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) fail(`${name} muss eine https-URL ohne Zugangsdaten, Parameter oder Fragment sein.`);
  if (!allowPath && url.pathname !== "/") fail(`${name} muss genau https://<Hostname> sein (ohne Pfad).`);
  return url;
}

export function mcpHttpConfigFromEnv(env: NodeJS.ProcessEnv = process.env): McpHttpConfig {
  const host = env.SAP_MCP_HTTP_HOST?.trim() || "127.0.0.1";
  if (!isIPv4(host) || host === "0.0.0.0" || host === "255.255.255.255") {
    fail("SAP_MCP_HTTP_HOST muss eine konkrete IPv4-Adresse dieses Rechners sein (nicht 0.0.0.0).");
  }
  const rawPort = env.SAP_MCP_HTTP_PORT?.trim();
  const port = rawPort ? Number(rawPort) : 3211;
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail("SAP_MCP_HTTP_PORT muss eine ganze Zahl zwischen 1 und 65535 sein.");
  const publicUrl = httpsUrl("SAP_MCP_PUBLIC_URL", env.SAP_MCP_PUBLIC_URL?.trim(), false);
  const issuerUrl = httpsUrl("SAP_MCP_OAUTH_ISSUER", env.SAP_MCP_OAUTH_ISSUER?.trim(), true);
  const issuer = issuerUrl.href.replace(/\/$/, "");
  const resource = `${publicUrl.origin}${MCP_PATH}`;
  const jwksUrl = env.SAP_MCP_OAUTH_JWKS_URL?.trim()
    ? httpsUrl("SAP_MCP_OAUTH_JWKS_URL", env.SAP_MCP_OAUTH_JWKS_URL.trim(), true).href
    : `${issuer}/protocol/openid-connect/certs`;
  const requiredRole = env.SAP_MCP_OAUTH_REQUIRED_ROLE?.trim() || undefined;
  const scopes = (env.SAP_MCP_OAUTH_SCOPES ?? "").split(/[\s,]+/).filter(Boolean);
  if (scopes.some(scope => !/^[\x21\x23-\x5B\x5D-\x7E]+$/.test(scope))) fail("SAP_MCP_OAUTH_SCOPES enthält ungültige Zeichen.");
  const rawHashes = (env.SAP_MCP_API_KEY_SHA256 ?? "").split(/[\s,]+/).filter(Boolean);
  if (rawHashes.some(hash => !/^[0-9a-fA-F]{64}$/.test(hash))) {
    fail("SAP_MCP_API_KEY_SHA256 muss SHA-256-Hashes als 64 Hex-Zeichen enthalten (mehrere durch Komma getrennt), nicht den Key selbst.");
  }
  return {
    host, port, publicOrigin: publicUrl.origin, publicHost: publicUrl.host, resource,
    issuer, audience: env.SAP_MCP_OAUTH_AUDIENCE?.trim() || resource, jwksUrl,
    ...(requiredRole ? { requiredRole } : {}), scopes,
    apiKeyHashes: rawHashes.map(hash => Buffer.from(hash, "hex")),
  };
}

export type VerifyToken = (token: string | undefined) => Promise<JwtCheck>;

function hasRole(claims: JwtClaims, role: string): boolean {
  const realm = claims.realm_access as { roles?: unknown } | undefined;
  return Array.isArray(realm?.roles) && realm.roles.includes(role);
}

function sendJson(response: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  response.end(JSON.stringify(data));
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") throw new HttpError(415, "JSON request required");
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    const bytes = chunk as Buffer; size += bytes.length;
    if (size > MAX_BODY) throw new HttpError(413, "Request too large");
    chunks.push(bytes);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; }
  catch { throw new HttpError(400, "Invalid JSON"); }
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** The HTTP front: metadata, token check, then one stateless MCP exchange per request. */
export function createMcpHttpServer(config: McpHttpConfig, newMcpServer: () => McpServer, verifyToken: VerifyToken, log: (line: string) => void = line => { process.stderr.write(`[sap-notes] ${line}\n`); }): Server {
  const metadataUrl = `${config.publicOrigin}${PRM_PATH}${MCP_PATH}`;
  const metadata = {
    resource: config.resource,
    authorization_servers: [config.issuer],
    bearer_methods_supported: ["header"],
    resource_name: "SAP Notes",
    ...(config.scopes.length > 0 ? { scopes_supported: config.scopes } : {}),
  };
  const challenge = (error?: string): string =>
    `Bearer resource_metadata="${metadataUrl}"${error ? `, error="${error}"` : ""}${config.scopes.length > 0 ? `, scope="${config.scopes.join(" ")}"` : ""}`;

  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (!response.headersSent) {
        const status = error instanceof HttpError ? error.status : 500;
        sendJson(response, status, { error: error instanceof HttpError ? error.message : "Internal error" });
      } else if (!response.writableEnded) response.destroy();
    });
  });
  server.requestTimeout = 120_000;
  server.headersTimeout = 10_000;

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader("X-Content-Type-Options", "nosniff");
    const address = server.address();
    const localHost = address && typeof address !== "string" ? `${address.address}:${address.port}` : "";
    const hostHeader = request.headers.host;
    // DNS rebinding protection: only the public name or the bound address.
    if (hostHeader !== config.publicHost && hostHeader !== localHost) throw new HttpError(403, "Invalid host");
    // Browsers send Origin; MCP clients run server-side or natively and do not.
    if (request.headers.origin !== undefined && request.headers.origin !== config.publicOrigin) throw new HttpError(403, "Invalid origin");
    const url = new URL(request.url ?? "/", config.publicOrigin);
    const method = request.method ?? "GET";

    if (url.pathname === PRM_PATH || url.pathname === `${PRM_PATH}${MCP_PATH}`) {
      if (method !== "GET") throw new HttpError(405, "Method not allowed");
      sendJson(response, 200, metadata, { "Cache-Control": "public, max-age=3600" });
      return;
    }
    if (url.pathname === "/health") {
      sendJson(response, 200, { status: "ok" });
      return;
    }
    if (url.pathname !== MCP_PATH) throw new HttpError(404, "Not found");

    const authorization = request.headers.authorization;
    const token = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : undefined;
    // A configured static API key is set by the operator and needs no realm role.
    if (!(token && matchesApiKey(token, config.apiKeyHashes))) {
      const result = await verifyToken(token);
      if (!result.ok) {
        // A request without any token is the normal start of the OAuth flow; log only real rejections.
        if (token) log(`401 token rejected: ${result.reason}`);
        sendJson(response, 401, { error: "invalid_token" }, { "WWW-Authenticate": challenge(token ? "invalid_token" : undefined) });
        return;
      }
      const { claims } = result;
      if (config.requiredRole && !hasRole(claims, config.requiredRole)) {
        log(`403 role ${config.requiredRole} missing: sub=${JSON.stringify(claims.sub ?? null)}, realm roles=${JSON.stringify((claims.realm_access as { roles?: unknown } | undefined)?.roles ?? null)}`);
        sendJson(response, 403, { error: "insufficient_scope" }, { "WWW-Authenticate": challenge("insufficient_scope") });
        return;
      }
    }
    // Stateless Streamable HTTP: no server-initiated streams, no sessions to hijack.
    if (method !== "POST") {
      sendJson(response, 405, { error: "Method not allowed" }, { Allow: "POST" });
      return;
    }
    const body = await readJson(request);
    const mcp = newMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    response.on("close", () => { void transport.close(); void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(request, response, body);
  }
  return server;
}

export async function run(envDirectories: readonly string[] = applicationEnvDirectories(import.meta.url)): Promise<void> {
  try {
    loadDotEnv(envDirectories);
    const config = mcpHttpConfigFromEnv();
    const sap: SapContext = createSapContext();
    const verifier = new JwtVerifier({ issuer: config.issuer, audience: config.audience, jwksUrl: config.jwksUrl });
    const server = createMcpHttpServer(config, () => createMcpServer(sap), token => verifier.check(token));
    let stopping = false;
    const shutdown = async (): Promise<void> => {
      if (stopping) return; stopping = true;
      server.close(); server.closeAllConnections();
      await sap.runner.shutdown(5_000);
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(config.port, config.host, resolve); });
    process.stderr.write(`[sap-notes] MCP over HTTP: http://${config.host}:${config.port}${MCP_PATH} (public ${config.resource}, issuer ${config.issuer}${config.apiKeyHashes.length > 0 ? `, ${config.apiKeyHashes.length} API key(s)` : ""})\n`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const message = code === "EADDRINUSE" ? "Port ist bereits belegt (SAP_MCP_HTTP_PORT)."
      : code === "EADDRNOTAVAIL" ? "SAP_MCP_HTTP_HOST ist auf diesem Rechner nicht vorhanden."
        : safeErrorMessage(error);
    process.stderr.write(`[sap-notes] ${message}\n`);
    process.exitCode = 1;
  }
}

if (isEntrypoint(import.meta.url)) await run();
