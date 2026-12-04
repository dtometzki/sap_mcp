import {
  scrubCredentialsFromEnv,
  loadConfig,
  SapSession,
  credentialsFromConfig,
  performAutoLogin,
  AccessDeniedError,
  fetchNote,
  resetTokenCache,
  searchNotes,
  wrapUntrustedPortalContent,
  fetchAttachmentList,
  formatAttachmentDownload,
  formatAttachmentList,
  openAttachmentStream,
  persistAttachmentStream,
  resetAttachmentListCache,
  safeErrorMessage,
  SessionExpiredError,
  ToolRunner,
  type Config,
} from "@sap-notes/core";
import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

/**
 * Builds the SAP context. loadDotEnv() must have run before: MCP clients start the
 * server with a bare environment, so SAPUSER/SAPPASSWORD and the URL overrides come
 * from the .env file next to the install.
 */
export function createSapContext(): SapContext {
  const require = createRequire(import.meta.url);
  const { version: pkgVersion } = require("../package.json") as { version: string };


  const config = loadConfig();
  // The password now lives in `config` only: keep it out of the environment that the
  // headless Chromium (and any other child process) would otherwise inherit.
  scrubCredentialsFromEnv();
  const session = new SapSession(config, true);
  const credentials = config.autoLoginEnabled ? credentialsFromConfig(config) : undefined;

  /**
   * Non-interactive re-login for the ToolRunner's recovery path. Undefined when no
   * credentials are configured, which keeps the previous behaviour (report the expiry and
   * let the user run `npm run login`) completely unchanged.
   */
  const resetCaches = (): void => {
    resetTokenCache();
    resetAttachmentListCache();
  };

  const reauthenticate = credentials
    ? async (): Promise<void> => {
        process.stderr.write("[sap-notes] session expired — attempting automatic login...\n");
        await performAutoLogin(config, credentials, true, undefined, undefined, session);
        process.stderr.write("[sap-notes] automatic login succeeded.\n");
      }
    : undefined;

  /**
   * Lazily started so the browser only launches on the first real tool call.
   * SapSession.start() is idempotent and concurrency-safe, so no extra flag needed.
   */
  function ensureSession(): Promise<void> {
    return session.start();
  }

  /** Persist refreshed cookies at most this often; see ToolRunner.persistSessionState(). */
  const STATE_SAVE_INTERVAL_MS = 5 * 60_000;

  const runner = new ToolRunner(
    {
      ensureSession,
      saveState: () => session.saveState(),
      close: () => session.close(),
      closeIdle: () => session.closeBrowser(),
      resetTokenCache: resetCaches,
      reauthenticate,
    },
    {
      idleTimeoutMs: config.idleTimeoutMs,
      stateSaveIntervalMs: STATE_SAVE_INTERVAL_MS,
      autoLoginCooldownMs: config.autoLoginCooldownMs,
    },
  );

  const context: SapContext = { config, session, runner, credentials: credentials !== undefined, resetCaches, version: pkgVersion };
  return context;
}

/** SAP access shared by every MCP connection of this process (one browser, one queue). */
export interface SapContext {
  config: Config;
  session: SapSession;
  runner: ToolRunner;
  /** Whether automatic re-login is configured (affects the session status text). */
  credentials: boolean;
  resetCaches: () => void;
  version: string;
}

/** A new MCP server object with all tools; cheap, so HTTP can create one per request. */
export function createMcpServer(context: SapContext): McpServer {
  const { config, session, runner, credentials, resetCaches } = context;
  const MAX_RESULTS = 25;
  const server = new McpServer({ name: "sap-notes", version: context.version });

  server.registerTool(
    "sap_notes_search",
    {
      title: "Search SAP Notes",
      description:
        "Full-text search for SAP Notes and Knowledge Base Articles in the authenticated SAP " +
        "support portal. Returns note numbers, titles and URLs. Use sap_note_get for the content.",
      inputSchema: {
        query: z
          .string()
          .trim()
          .min(2)
          .max(500)
          .describe("Search terms, e.g. 'HANA backup failed error 447'"),
        limit: z.number().int().min(1).max(MAX_RESULTS).default(10),
      },
    },
    async ({ query, limit }) =>
      runner.execute(
        () => searchNotes(session, config, query, limit),
        (hits) =>
          hits.length === 0
            ? `No notes found for: ${query}`
            : // Titles come from the portal too — same trust boundary as the note body.
              wrapUntrustedPortalContent(
                "search results",
                hits.map((hit) => `${hit.id} — ${hit.title}\n${hit.url}`).join("\n\n"),
              ),
      ),
  );

  const NOTE_NUMBER_SCHEMA = z.string().regex(/^\d{4,10}$/, "Note number must be 4-10 digits");

  server.registerTool(
    "sap_note_get",
    {
      title: "Get SAP Note",
      description:
        "Fetch the full content of a single SAP Note or KBA by its number, as Markdown " +
        "(symptom, reason, solution, validity, references).",
      inputSchema: {
        number: NOTE_NUMBER_SCHEMA,
      },
    },
    async ({ number }) =>
      runner.execute(
        () => fetchNote(session, config, number),
        (note) => {
          const limit = 80_000;
          const truncated = note.markdown.length > limit;
          const body = truncated ? note.markdown.slice(0, limit) : note.markdown;
          const suffix = truncated
            ? `\n\n[Output truncated — the complete note is at ${note.url}]`
            : "";
          return wrapUntrustedPortalContent(
            `SAP Note ${note.id}`,
            `# ${note.id} — ${note.title}\n\nSource: ${note.url}\n\n${body}${suffix}`,
          );
        },
      ),
  );

  server.registerTool(
    "sap_note_attachments",
    {
      title: "List SAP Note Attachments",
      description:
        "List the file attachments of a SAP Note or KBA (file name and size). " +
        "Use sap_note_attachment_get to download one. While a new note version is in " +
        "preparation, the portal may hide attachments (KBA 3453681).",
      inputSchema: {
        number: NOTE_NUMBER_SCHEMA,
      },
    },
    async ({ number }) =>
      runner.execute(
        () => fetchAttachmentList(session, config, number),
        (attachments) =>
          attachments.length === 0
            ? formatAttachmentList(number, attachments)
            : // File names are portal-supplied strings, not something the client should act on.
              wrapUntrustedPortalContent(
                "attachment list",
                formatAttachmentList(number, attachments),
              ),
      ),
  );

  server.registerTool(
    "sap_note_attachment_get",
    {
      title: "Download SAP Note Attachment",
      description:
        "Download one attachment of a SAP Note or KBA to disk " +
        "(SAP_ATTACHMENT_DIR, default ~/Downloads/sap-notes/<note>/). " +
        "Text attachments (.txt, .sql, .csv, ...) are additionally returned inline.",
      inputSchema: {
        number: NOTE_NUMBER_SCHEMA,
        fileName: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe(
            "File name as listed by sap_note_attachments (case-insensitive, substring is " +
              "enough if unique). May be omitted when the note has exactly one attachment.",
          ),
      },
    },
    async ({ number, fileName }) => {
      try {
        const stream = await runner.executeValue(() =>
          openAttachmentStream(session, config, number, fileName, new AbortController().signal),
        );
        const download = await persistAttachmentStream(config, number, stream);
        return { content: [{ type: "text", text: formatAttachmentDownload(download) }] };
      } catch (error) {
        const text =
          error instanceof SessionExpiredError || error instanceof AccessDeniedError
            ? safeErrorMessage(error)
            : error instanceof Error
              ? `SAP portal request failed: ${safeErrorMessage(error)}`
              : "SAP portal request failed with an unknown error.";
        return { isError: true, content: [{ type: "text", text }] };
      }
    },
  );

  server.registerTool(
    "sap_session_status",
    {
      title: "SAP Session Status",
      description:
        "Check whether the stored SAP session is still authenticated. " +
        "Use this to proactively detect an expired session before running searches.",
      inputSchema: {},
    },
    async () =>
      runner.execute(
        async () => {
          const authenticated = await session.isAuthenticated();
          if (!authenticated) {
            // Drop the dead context here, because returning false is not an error and so
            // never reaches the runner's recovery path. Without this the server would keep
            // using the expired cookie jar instead of re-reading session.json on the next call.
            resetCaches();
            // Already inside the serialized queue — close directly, do not re-enqueue.
            await session.close().catch(() => undefined);
          }
          return authenticated;
        },
        (authenticated) =>
          authenticated
            ? "SAP session is valid and authenticated."
            : credentials
              ? "SAP session is expired. The next tool call will attempt an automatic login " +
                "with the credentials from .env; run `npm run login` if that fails (e.g. MFA)."
              : "SAP session is expired. Run `npm run login` to re-authenticate.",
        { persistState: false },
      ),
  );

  return server;
}
