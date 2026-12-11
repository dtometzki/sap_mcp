import assert from "node:assert/strict";
import test from "node:test";
import { request as httpRequest } from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";
import { JwtVerifier } from "@sap-notes/core";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { apiKeyHash, createMcpHttpServer, matchesApiKey, mcpHttpConfigFromEnv, type McpHttpConfig, type VerifyToken } from "./http-server.js";

const BASE_ENV = {
  SAP_MCP_PUBLIC_URL: "https://mcp.example.com",
  SAP_MCP_OAUTH_ISSUER: "https://auth.example.com/realms/home",
};

test("HTTP MCP configuration requires a public https origin and an https issuer", () => {
  const config = mcpHttpConfigFromEnv(BASE_ENV);
  assert.equal(config.host, "127.0.0.1"); assert.equal(config.port, 3211);
  assert.equal(config.resource, "https://mcp.example.com/mcp");
  assert.equal(config.audience, "https://mcp.example.com/mcp");
  assert.equal(config.issuer, "https://auth.example.com/realms/home");
  assert.equal(config.jwksUrl, "https://auth.example.com/realms/home/protocol/openid-connect/certs");
  assert.equal(config.requiredRole, undefined); assert.deepEqual(config.scopes, []);
  const custom = mcpHttpConfigFromEnv({ ...BASE_ENV, SAP_MCP_HTTP_HOST: "192.0.2.10", SAP_MCP_HTTP_PORT: "3300", SAP_MCP_OAUTH_AUDIENCE: "sap-notes-mcp", SAP_MCP_OAUTH_REQUIRED_ROLE: "sap-notes", SAP_MCP_OAUTH_SCOPES: "openid sap-notes" });
  assert.equal(custom.host, "192.0.2.10"); assert.equal(custom.port, 3300); assert.equal(custom.audience, "sap-notes-mcp");
  assert.equal(custom.requiredRole, "sap-notes"); assert.deepEqual(custom.scopes, ["openid", "sap-notes"]);
  const invalid: Record<string, string | undefined>[] = [
    { SAP_MCP_PUBLIC_URL: undefined }, { SAP_MCP_PUBLIC_URL: "http://mcp.example.com" }, { SAP_MCP_PUBLIC_URL: "https://mcp.example.com/mcp" },
    { SAP_MCP_OAUTH_ISSUER: undefined }, { SAP_MCP_OAUTH_ISSUER: "http://auth.example.com/realms/home" },
    { SAP_MCP_HTTP_HOST: "0.0.0.0" }, { SAP_MCP_HTTP_HOST: "localhost" }, { SAP_MCP_HTTP_PORT: "70000" }, { SAP_MCP_OAUTH_SCOPES: "bad\"scope" },
  ];
  for (const change of invalid) assert.throws(() => mcpHttpConfigFromEnv({ ...BASE_ENV, ...change }), /SAP_MCP_/, JSON.stringify(change));
});

test("API key hashes are parsed from SAP_MCP_API_KEY_SHA256 and compared by hash", () => {
  assert.deepEqual(mcpHttpConfigFromEnv(BASE_ENV).apiKeyHashes, []);
  const first = apiKeyHash("smk_first").toString("hex");
  const second = apiKeyHash("smk_second").toString("hex").toUpperCase();
  const config = mcpHttpConfigFromEnv({ ...BASE_ENV, SAP_MCP_API_KEY_SHA256: ` ${first}, ${second} ` });
  assert.equal(config.apiKeyHashes.length, 2);
  assert.ok(matchesApiKey("smk_first", config.apiKeyHashes));
  assert.ok(matchesApiKey("smk_second", config.apiKeyHashes));
  assert.ok(!matchesApiKey("smk_other", config.apiKeyHashes));
  assert.ok(!matchesApiKey(first, config.apiKeyHashes), "the hash itself is not a key");
  assert.ok(!matchesApiKey("smk_first", []));
  for (const bad of ["smk_plain_key", first.slice(1), `${first}0`, `${first},zz`]) {
    assert.throws(() => mcpHttpConfigFromEnv({ ...BASE_ENV, SAP_MCP_API_KEY_SHA256: bad }), /SAP_MCP_API_KEY_SHA256/, bad);
  }
});

test("a configured API key is accepted as bearer token without a realm role; others still need a valid token", async () => {
  const logs: string[] = [];
  const app = await start({ requiredRole: "sap-notes", apiKeyHashes: [apiKeyHash("smk_grok")] }, verifyFake, logs);
  try {
    const ok = await app.send("/mcp", { body: initialize, headers: { Authorization: "Bearer smk_grok" } });
    assert.equal(ok.status, 200); assert.match(ok.body, /"name":"sap-notes"/);
    const wrong = await app.send("/mcp", { body: initialize, headers: { Authorization: "Bearer smk_wrong" } });
    assert.equal(wrong.status, 401);
    assert.equal((await app.send("/mcp", { body: initialize, headers: { Authorization: "smk_grok" } })).status, 401, "the Bearer prefix is required");
    assert.equal((await app.send("/mcp", { body: initialize, headers: { Authorization: "Bearer smk_grok", Host: "evil.example.com" } })).status, 403);
    assert.equal((await app.send("/mcp", { body: initialize, headers: { Authorization: "Bearer good" } })).status, 200, "OAuth tokens keep working");
    assert.ok(!logs.some(line => line.includes("smk_")), "no key material in logs");
  } finally { app.close(); }
});

function demoServer(): McpServer {
  const server = new McpServer({ name: "sap-notes", version: "0.0.0-test" });
  server.registerTool("ping", { description: "test", inputSchema: {} }, () => ({ content: [{ type: "text", text: "pong" }] }));
  return server;
}

async function start(config: Partial<McpHttpConfig>, verify: VerifyToken, logs: string[] = []) {
  const full: McpHttpConfig = { ...mcpHttpConfigFromEnv(BASE_ENV), ...config };
  const server = createMcpHttpServer(full, demoServer, verify, line => logs.push(line));
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address(); if (!address || typeof address === "string") throw new Error("No address");
  const send = (path: string, options: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) => new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = httpRequest({ host: "127.0.0.1", port: address.port, path, method: options.method ?? (payload ? "POST" : "GET"), headers: { Host: "mcp.example.com", ...(payload ? { "Content-Type": "application/json", Accept: "application/json, text/event-stream" } : {}), ...options.headers } }, res => {
      let text = ""; res.setEncoding("utf8"); res.on("data", chunk => { text += chunk; });
      res.once("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.once("error", reject); req.end(payload);
  });
  return { server, port: address.port, send, close: () => { server.close(); server.closeAllConnections(); } };
}

const verifyFake: VerifyToken = token => Promise.resolve(
  token === "good" ? { ok: true, claims: { sub: "me", realm_access: { roles: ["sap-notes"] } } }
    : token === "no-role" ? { ok: true, claims: { sub: "other" } } : { ok: false, reason: "test rejection" },
);
const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };

test("metadata is public; MCP requests need a bearer token, the role, the right host and no foreign origin", async () => {
  const logs: string[] = [];
  const app = await start({ requiredRole: "sap-notes" }, verifyFake, logs);
  try {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const prm = await app.send(path);
      assert.equal(prm.status, 200);
      assert.deepEqual(JSON.parse(prm.body), { resource: "https://mcp.example.com/mcp", authorization_servers: ["https://auth.example.com/realms/home"], bearer_methods_supported: ["header"], resource_name: "SAP Notes" });
    }
    const missing = await app.send("/mcp", { body: initialize });
    assert.equal(missing.status, 401);
    assert.equal(missing.headers["www-authenticate"], 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"');
    const bad = await app.send("/mcp", { body: initialize, headers: { Authorization: "Bearer forged" } });
    assert.equal(bad.status, 401); assert.match(String(bad.headers["www-authenticate"]), /error="invalid_token"/);
    const basic = await app.send("/mcp", { body: initialize, headers: { Authorization: "Basic Z29vZA==" } });
    assert.equal(basic.status, 401);
    const noRole = await app.send("/mcp", { body: initialize, headers: { Authorization: "Bearer no-role" } });
    assert.equal(noRole.status, 403); assert.match(String(noRole.headers["www-authenticate"]), /insufficient_scope/);
    assert.equal((await app.send("/mcp", { body: initialize, headers: { Authorization: "Bearer good", Host: "evil.example.com" } })).status, 403);
    assert.equal((await app.send("/mcp", { body: initialize, headers: { Authorization: "Bearer good", Origin: "https://evil.example.com" } })).status, 403);
    assert.equal((await app.send("/mcp", { headers: { Authorization: "Bearer good" } })).status, 405);
    assert.equal((await app.send("/other", { headers: { Authorization: "Bearer good" } })).status, 404);
    assert.equal((await app.send("/mcp", { body: initialize, headers: { Authorization: "Bearer good", "Content-Type": "text/plain" } })).status, 415);
    const ok = await app.send("/mcp", { body: initialize, headers: { Authorization: "Bearer good", Origin: "https://mcp.example.com" } });
    assert.equal(ok.status, 200); assert.match(ok.body, /"name":"sap-notes"/);
    assert.equal((await app.send("/health")).status, 200);
    assert.ok(logs.some(line => line === "401 token rejected: test rejection"), "rejections are logged with their reason");
    assert.ok(logs.some(line => /^403 role sap-notes missing: sub="other"/.test(line)));
    assert.ok(!logs.some(line => line.includes("forged")), "no token material in logs");
    assert.ok(!logs.some(line => line.startsWith("401") && !line.includes(":")), "requests without a token are not logged");
  } finally { app.close(); }
});

test("an MCP client with a real RS256 token lists and calls tools over HTTP", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig" };
  const seconds = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const issue = (claims: Record<string, unknown>) => {
    const head = encode({ alg: "RS256", kid: "k1", typ: "JWT" });
    const body = encode({ iss: "https://auth.example.com/realms/home", aud: ["account", "https://mcp.example.com/mcp"], exp: seconds + 300, sub: "me", ...claims });
    return `${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), privateKey).toString("base64url")}`;
  };
  const verifier = new JwtVerifier({ issuer: "https://auth.example.com/realms/home", audience: "https://mcp.example.com/mcp", jwksUrl: "https://auth.example.com/realms/home/protocol/openid-connect/certs" }, () => Promise.resolve({ keys: [jwk] }));
  const logs: string[] = [];
  const app = await start({}, token => verifier.check(token), logs);
  try {
    const client = new Client({ name: "http-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${app.port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${issue({})}` } } }));
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["ping"]);
    assert.match(JSON.stringify(await client.callTool({ name: "ping", arguments: {} })), /pong/);
    await client.close();
    const wrongAudience = await app.send("/mcp", { body: initialize, headers: { Authorization: `Bearer ${issue({ aud: "account" })}` } });
    assert.equal(wrongAudience.status, 401, "a token for another resource is rejected");
    assert.match(logs.at(-1) ?? "", /^401 token rejected: audience mismatch: aud="account"/);
  } finally { app.close(); }
});
