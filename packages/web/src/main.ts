import {
  applicationEnvDirectories,
  isEntrypoint,
  loadConfig,
  intFromEnv,
  loadDotEnv,
  scrubCredentialsFromEnv,
  safeErrorMessage,
} from "@sap-notes/core";
import { join } from "node:path";
import { mkdir, open, readFile, rm } from "node:fs/promises";
import { Vault, WebError } from "./vault.js";
import { BrowserSapGateway, WebService } from "./sap.js";
import { createWebServer, describeListenError } from "./http.js";
import { AccessVerifier, publicAccessFromEnv } from "./access.js";
import { parseLockPid, webDataDirectory, webHost, webLockPath, webOrigin, webPort } from "./paths.js";

async function main(envDirectories: readonly string[]): Promise<void> {
  loadDotEnv(envDirectories);
  // Explicitly exclude legacy credentials from web configuration and browser environment.
  scrubCredentialsFromEnv();
  const config = { ...loadConfig(), username: undefined, password: undefined, autoLoginEnabled: true };
  const port = webPort();
  const host = webHost();
  const access = publicAccessFromEnv();
  const idleLockMs = intFromEnv("SAP_WEB_IDLE_LOCK_MS", 30 * 60_000, 0);
  const directory = webDataDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lockPath = webLockPath(directory);
  const acquire = async () => {
    try { return await open(lockPath, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const pid = parseLockPid(await readFile(lockPath, "utf8"));
      if (pid === undefined) throw new WebError("ALREADY_RUNNING", "Sperrdatei prüfen: server.lock im Web-Datenverzeichnis.");
      try { process.kill(pid, 0); }
      catch (probe) {
        if ((probe as NodeJS.ErrnoException).code === "ESRCH") {
          // Two starters may clean up the same stale lock; the loser must get the same
          // readable message instead of a raw EEXIST from the second exclusive open.
          await rm(lockPath, { force: true });
          try { return await open(lockPath, "wx", 0o600); }
          catch (retry) { if ((retry as NodeJS.ErrnoException).code !== "EEXIST") throw retry; }
        }
      }
      throw new WebError("ALREADY_RUNNING", "Für dieses Datenverzeichnis läuft bereits eine App.");
    }
  };
  const lockFile = await acquire();
  await lockFile.writeFile(String(process.pid));
  const vault = new Vault(join(directory, "vault.enc"));
  const service = new WebService(vault, (store, credentials) => new BrowserSapGateway(config, store, credentials));
  const verifier = access ? new AccessVerifier(access) : undefined;
  const server = createWebServer(service, {
    idleLockMs,
    ...(access && verifier ? { publicAccess: { origin: access.origin, host: access.host, verify: (token: string | undefined) => verifier.verify(token) } } : {}),
  });
  let stopping = false;
  const shutdown = async (): Promise<void> => {
    if (stopping) return; stopping = true;
    server.close();
    await service.lock();
    server.closeAllConnections();
    await lockFile.close(); await rm(lockPath, { force: true });
  };
  process.once("SIGINT", () => { void shutdown(); });
  process.once("SIGTERM", () => { void shutdown(); });
  try {
    await new Promise<void>((resolveStart, reject) => { server.once("error", reject); server.listen(port, host, resolveStart); });
    console.log(`SAP Notes: ${webOrigin(host, port)}`);
    if (access) console.log(`SAP Notes (Cloudflare Access): ${access.origin}`);
  } catch (error) { await shutdown(); throw describeListenError(error, port, host); }
}
export async function run(envDirectories: readonly string[] = applicationEnvDirectories(import.meta.url)): Promise<void> {
  await main(envDirectories).catch((error: unknown) => {
    console.error(error instanceof WebError ? error.message : safeErrorMessage(error));
    process.exitCode = 1;
  });
}

if (isEntrypoint(import.meta.url)) await run();
