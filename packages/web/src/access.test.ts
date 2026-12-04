import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccessVerifier, publicAccessFromEnv } from "./access.js";
import { createWebServer } from "./http.js";
import { Vault } from "./vault.js";
import { WebService, type SapGateway, type SapStatus } from "./sap.js";

const ISSUER = "https://team.cloudflareaccess.com";
const AUD = "a".repeat(64);
const NOW = 1_800_000_000_000;

function keyPair(kid: string): { kid: string; privateKey: KeyObject; jwk: Record<string, unknown> } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" } };
}

function token(key: { kid: string; privateKey: KeyObject }, claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const seconds = Math.floor(NOW / 1000);
  const head = encode({ alg: "RS256", kid: key.kid, typ: "JWT", ...header });
  const body = encode({ aud: [AUD], iss: ISSUER, exp: seconds + 600, iat: seconds, nbf: seconds, email: "me@example.com", ...claims });
  return `${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), key.privateKey).toString("base64url")}`;
}

test("public access settings are all-or-nothing and strictly formatted", () => {
  assert.equal(publicAccessFromEnv({}), undefined);
  const config = publicAccessFromEnv({ SAP_WEB_PUBLIC_ORIGIN: "https://notes.example.com/", SAP_WEB_ACCESS_TEAM_DOMAIN: "https://Team.cloudflareaccess.com", SAP_WEB_ACCESS_AUD: AUD });
  assert.deepEqual(config, { origin: "https://notes.example.com", host: "notes.example.com", issuer: ISSUER, audience: AUD });
  const valid = { SAP_WEB_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", SAP_WEB_ACCESS_AUD: AUD };
  for (const origin of ["http://notes.example.com", "https://notes.example.com:8443", "https://notes.example.com/app", "https://user@notes.example.com", "https://notes.example.com/?x=1", "notes.example.com"]) {
    assert.throws(() => publicAccessFromEnv({ ...valid, SAP_WEB_PUBLIC_ORIGIN: origin }), /SAP_WEB_PUBLIC_ORIGIN/, origin);
  }
  assert.throws(() => publicAccessFromEnv({ SAP_WEB_PUBLIC_ORIGIN: "https://notes.example.com" }), /SAP_WEB_ACCESS_AUD/);
  assert.throws(() => publicAccessFromEnv({ SAP_WEB_PUBLIC_ORIGIN: "https://notes.example.com", SAP_WEB_ACCESS_TEAM_DOMAIN: "evil.example.com", SAP_WEB_ACCESS_AUD: AUD }), /cloudflareaccess/);
  assert.throws(() => publicAccessFromEnv({ SAP_WEB_PUBLIC_ORIGIN: "https://notes.example.com", SAP_WEB_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", SAP_WEB_ACCESS_AUD: "x y" }), /AUD/);
  assert.throws(() => publicAccessFromEnv({ SAP_WEB_ACCESS_AUD: AUD }), /nur zusammen/);
});

test("Access tokens need the team's signature, the application audience, the issuer and a current lifetime", async () => {
  const key = keyPair("k1"); const other = keyPair("k1");
  let fetches = 0; const urls: string[] = [];
  const verifier = new AccessVerifier({ issuer: ISSUER, audience: AUD }, url => { fetches++; urls.push(url); return Promise.resolve({ keys: [key.jwk] }); }, () => NOW);
  assert.equal(await verifier.verify(token(key)), true);
  assert.deepEqual(urls, [`${ISSUER}/cdn-cgi/access/certs`]);
  assert.equal(await verifier.verify(token(key, { aud: "x".repeat(64) })), false);
  assert.equal(await verifier.verify(token(key, { aud: ["other", AUD] })), true);
  assert.equal(await verifier.verify(token(key, { iss: "https://evil.cloudflareaccess.com" })), false);
  assert.equal(await verifier.verify(token(key, { exp: Math.floor(NOW / 1000) - 120 })), false);
  assert.equal(await verifier.verify(token(key, { exp: undefined })), false);
  assert.equal(await verifier.verify(token(key, { nbf: Math.floor(NOW / 1000) + 600 })), false);
  assert.equal(await verifier.verify(token(other)), false, "same kid, foreign key");
  assert.equal(await verifier.verify(token(key, {}, { alg: "HS256" })), false);
  assert.equal(await verifier.verify(token(key, {}, { alg: "none" })), false);
  const [head, body] = token(key).split(".");
  assert.equal(await verifier.verify(`${head}.${body}.`), false);
  assert.equal(await verifier.verify(undefined), false);
  assert.equal(await verifier.verify("not-a-jwt"), false);
  assert.equal(await verifier.verify("x".repeat(9000)), false);
  assert.equal(fetches, 1, "keys are cached");
});

test("an unknown key id refreshes the keys at most every 30 seconds; fetch failures deny", async () => {
  const first = keyPair("k1"); const rotated = keyPair("k2");
  let now = NOW; let served = [first.jwk]; let fetches = 0; let broken = false;
  const verifier = new AccessVerifier({ issuer: ISSUER, audience: AUD }, () => { fetches++; return broken ? Promise.reject(new Error("down")) : Promise.resolve({ keys: served }); }, () => now);
  assert.equal(await verifier.verify(token(first)), true);
  served = [first.jwk, rotated.jwk];
  assert.equal(await verifier.verify(token(rotated)), false, "too soon to refresh");
  now += 31_000;
  assert.equal(await verifier.verify(token(rotated)), true);
  assert.equal(fetches, 2);
  const failing = new AccessVerifier({ issuer: ISSUER, audience: AUD }, () => { fetches++; broken = true; return Promise.reject(new Error("down")); }, () => NOW);
  assert.equal(await failing.verify(token(first)), false);
});

class IdleSap implements SapGateway {
  status: SapStatus = "unknown";
  check(): Promise<SapStatus> { return Promise.resolve("unknown"); }
  search(): Promise<never[]> { return Promise.resolve([]); }
  note(): Promise<never> { return Promise.reject(new Error("unused")); }
  attachments(): Promise<never[]> { return Promise.resolve([]); }
  download(): Promise<never> { return Promise.reject(new Error("unused")); }
  interactiveStart(): Promise<void> { return Promise.resolve(); }
  interactiveFinish(): Promise<void> { return Promise.resolve(); }
  interactiveCancel(): Promise<void> { return Promise.resolve(); }
  close(): Promise<void> { return Promise.resolve(); }
}

test("the public host is served only with a valid Access token and its own origin", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sap-web-access-"));
  const service = new WebService(new Vault(join(directory, "vault.enc")), () => new IdleSap());
  const server = createWebServer(service, { publicAccess: { origin: "https://notes.example.com", host: "notes.example.com", verify: value => Promise.resolve(value === "good") } });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address(); if (!address || typeof address === "string") throw new Error("No address");
  const send = (path: string, headers: Record<string, string>, data?: unknown) => new Promise<{ status: number; cookie: string }>((resolve, reject) => {
    const payload = data === undefined ? undefined : JSON.stringify(data);
    const req = httpRequest({ host: "127.0.0.1", port: address.port, path, method: payload ? "POST" : "GET", headers: { ...headers, ...(payload ? { "Content-Type": "application/json" } : {}) } }, res => {
      res.resume(); res.once("end", () => resolve({ status: res.statusCode ?? 0, cookie: String(res.headers["set-cookie"] ?? "") }));
    });
    req.once("error", reject); req.end(payload);
  });
  try {
    const host = { Host: "notes.example.com" };
    assert.equal((await send("/", host)).status, 403, "no token, not even the page");
    assert.equal((await send("/api/about", { ...host, "Cf-Access-Jwt-Assertion": "bad" })).status, 403);
    assert.equal((await send("/", { ...host, "Cf-Access-Jwt-Assertion": "good" })).status, 200);
    // Redirect back from the Access login: a cross-site top-level navigation to the start page.
    const navigation = { ...host, "Cf-Access-Jwt-Assertion": "good", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate" };
    assert.equal((await send("/", navigation)).status, 200);
    assert.equal((await send("/api/state", navigation)).status, 403, "only the start page");
    assert.equal((await send("/app.js", navigation)).status, 403);
    assert.equal((await send("/", { ...navigation, "Sec-Fetch-Mode": "cors" })).status, 403);
    const authed = { ...host, "Cf-Access-Jwt-Assertion": "good" };
    assert.equal((await send("/api/setup", { ...authed, Origin: `http://127.0.0.1:${address.port}` }, { password: "master test password 123" })).status, 403);
    assert.equal((await send("/api/setup", { ...authed, Origin: "http://notes.example.com" }, { password: "master test password 123" })).status, 403);
    const setup = await send("/api/setup", { ...authed, Origin: "https://notes.example.com" }, { password: "master test password 123" });
    assert.equal(setup.status, 200); assert.match(setup.cookie, /; Secure;/);
    assert.equal((await send("/api/state", { Host: "other.example.com", "Cf-Access-Jwt-Assertion": "good" })).status, 403);
    const local = { Host: `127.0.0.1:${address.port}`, Origin: `http://127.0.0.1:${address.port}` };
    const unlock = await send("/api/unlock", local, { password: "master test password 123" });
    assert.equal(unlock.status, 200, "local access needs no Access token"); assert.doesNotMatch(unlock.cookie, /Secure/);
  } finally {
    server.close(); server.closeAllConnections(); await service.lock();
    await rm(directory, { recursive: true, force: true });
  }
});
