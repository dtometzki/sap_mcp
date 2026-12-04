import { applicationEnvDirectories, isEntrypoint, loadDotEnv } from "@sap-notes/core";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer, createSapContext } from "./tools.js";

export async function run(envDirectories: readonly string[] = applicationEnvDirectories(import.meta.url)): Promise<void> {
  // Must run before loadConfig(): MCP clients start the server with a bare environment,
  // so SAPUSER/SAPPASSWORD and the URL overrides come from the .env file next to the install.
  loadDotEnv(envDirectories);
  const context = createSapContext();
  const { runner } = context;
  const server = createMcpServer(context);

  const SHUTDOWN_TIMEOUT_MS = 5_000;
  let isShuttingDown = false;

  async function shutdown(): Promise<void> {
    if (isShuttingDown) return;
    isShuttingDown = true;
    // Close the MCP transport first so no new requests arrive.
    await server.close().catch(() => undefined);
    // Waits for queued work, then closes the browser (bounded by its own timeout).
    await runner.shutdown(SHUTDOWN_TIMEOUT_MS);
  }

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  // The MCP client may disappear without sending a signal (crash, some Windows hosts).
  // stdin closing is the reliable cross-platform sign that the client is gone; without
  // this, a running Playwright browser would keep an orphaned process alive.
  process.stdin.on("close", () => void shutdown());

  await server.connect(new StdioServerTransport());
}

if (isEntrypoint(import.meta.url)) await run();
