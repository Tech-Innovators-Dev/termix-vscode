import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { Router } from "express";
import type { Client } from "ssh2";
import {
  sessionOnly,
  type PluginContext,
} from "@termix-ssh/plugin-sdk/backend";
import { isSessionId } from "./remote-scripts.js";
import { WorkspaceHistory } from "./history.js";
import { parseWorkspaces, pathProblem } from "../shared/workspaces.js";
import { ERR_TOO_MANY_SESSIONS } from "./session-manager.js";
import type { VSCodeSessionManager } from "./session-manager.js";
import { forwardHttp, forwardUpgrade, SANDBOX_CSP, sendText } from "./proxy.js";
import { PAGE_SHIM_PATH, PAGE_SHIM_SOURCE, WS_ROUTE } from "./page-shim.js";

/** Served without Termix's login: the ticket in the path is checked instead. */
export const PUBLIC_ROUTES = ["/s/:ticket/*"];

const SOCKET_REFUSED =
  "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
const MAX_START_BODY_BYTES = 16 * 1024;

/** The router skips body parsing so proxied request bodies stay streamable. */
function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_START_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const parsed: unknown = JSON.parse(
          Buffer.concat(chunks).toString("utf8") || "{}",
        );
        resolve(
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {},
        );
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

export function createProxyRouter(
  ctx: PluginContext,
  router: Router,
  sessionManager: VSCodeSessionManager,
  history: WorkspaceHistory = new WorkspaceHistory(ctx),
) {
  // Per route, since the ticket route has no signed-in user to check.
  const mayUse = ctx.rbac.require("use") as never;
  // The page is an editor and terminal for a person at a browser, not for an API key.
  const inPerson = sessionOnly() as never;
  const mayConnect = async (hostId: number) =>
    (await ctx.hosts.checkAccess(hostId, "connect")).hasAccess;
  const log = (message: string) => ctx.log.warn(message);

  /**
   * @openapi
   * /plugin-api/termix-vscode/session/start:
   *   post:
   *     summary: Start a code-server session on a host over SSH
   *     tags:
   *       - VS Code
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               hostId:
   *                 type: integer
   *               workspacePath:
   *                 type: string
   *     responses:
   *       200:
   *         description: Session started
   *       400:
   *         description: Missing or invalid hostId or workspacePath
   *       403:
   *         description: Without the use permission, or with an API key instead of a login
   *       404:
   *         description: The host is not one the user can connect to
   *       422:
   *         description: code-server is not installed on the host, or the workspace path does not exist
   *       429:
   *         description: Too many open sessions
   */
  router.post("/session/start", mayUse, inPerson, async (req, res) => {
    const ownerId = ctx.currentActor();
    if (!ownerId) return res.status(401).json({ error: "Not signed in" });

    let body: { hostId?: unknown; workspacePath?: unknown };
    try {
      body = await readJsonBody(req as IncomingMessage);
    } catch (err) {
      return res.status(400).json({ error: (err as Error).message });
    }

    const hostId = Number(body.hostId);
    if (!Number.isInteger(hostId) || hostId < 1) {
      return res.status(400).json({ error: "Missing or invalid hostId" });
    }
    const workspace = body.workspacePath;
    if (
      workspace !== undefined &&
      (typeof workspace !== "string" || pathProblem(workspace.trim()))
    ) {
      return res.status(400).json({ error: "Invalid workspacePath" });
    }

    try {
      const [customBinaryPath, defaultWorkspace] = await Promise.all([
        ctx.settings.getHost<string>(hostId, "vscodePath"),
        ctx.settings.getHost<string>(hostId, "defaultWorkspace"),
      ]);

      if (!(await mayConnect(hostId)))
        return res.status(404).json({ error: "Host not found" });
      // connect applies the actor's access to the host.
      const connection = await ctx.ssh.connect<Client>(hostId, {
        purpose: "vscode",
        profile: "session",
      });

      const workspacePath =
        (workspace as string | undefined)?.trim() || defaultWorkspace || "~";
      const session = await sessionManager
        .startSession({
          client: connection.client,
          disconnect: connection.dispose,
          hostId,
          ownerId,
          workspacePath,
          customBinaryPath: customBinaryPath || undefined,
        })
        .catch(async (err: unknown) => {
          // A remembered path that is gone must not be offered again.
          if (
            err instanceof Error &&
            (err.message === "ERR_WORKSPACE_NOT_FOUND" ||
              err.message === "ERR_WORKSPACE_UNSUPPORTED")
          ) {
            await history
              .forget(ownerId, hostId, workspacePath)
              .catch(() => undefined);
          }
          throw err;
        });
      await history
        .record(ownerId, hostId, workspacePath)
        .catch((err: Error) => {
          ctx.log.warn(`vscode workspace history not saved: ${err.message}`);
        });

      return res.json({
        sessionId: session.sessionId,
        iframeUrl: `${ctx.http.baseUrl(req)}/plugin-api/${ctx.pluginId}/session/${session.sessionId}/open`,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      if (message === "ERR_CODE_SERVER_NOT_INSTALLED") {
        return res.status(422).json({
          code: "NOT_INSTALLED",
          error: "code-server executable not found on target host",
        });
      }
      if (message === "ERR_WORKSPACE_NOT_FOUND") {
        return res.status(422).json({
          code: "WORKSPACE_NOT_FOUND",
          error: "That folder or file does not exist on the host",
        });
      }
      if (message === "ERR_WORKSPACE_UNSUPPORTED") {
        return res.status(422).json({
          code: "WORKSPACE_UNSUPPORTED",
          error: "Open a folder or a .code-workspace file, not a single file",
        });
      }
      if (message === ERR_TOO_MANY_SESSIONS) {
        return res.status(429).json({
          code: "TOO_MANY_SESSIONS",
          error: "Too many open VS Code sessions",
        });
      }
      ctx.log.error(`vscode session start failed: ${message}`);
      return res
        .status(500)
        .json({ error: message || "Failed to start session" });
    }
  });

  /**
   * @openapi
   * /plugin-api/termix-vscode/workspaces/{hostId}:
   *   get:
   *     summary: The workspaces a host offers the signed-in user
   *     description: The host's named workspaces and default, and the paths the user opened on it before, newest first.
   *     tags:
   *       - VS Code
   *     parameters:
   *       - in: path
   *         name: hostId
   *         required: true
   *         schema:
   *           type: integer
   *     responses:
   *       200:
   *         description: Default path, named workspaces and recent paths
   *       400:
   *         description: Invalid hostId
   *       404:
   *         description: The host is not one the user can connect to
   */
  router.get("/workspaces/:hostId", mayUse, async (req, res) => {
    const ownerId = ctx.currentActor();
    if (!ownerId) return res.status(401).json({ error: "Not signed in" });

    const hostId = Number(req.params.hostId);
    if (!Number.isInteger(hostId) || hostId < 1)
      return res.status(400).json({ error: "Invalid hostId" });

    try {
      if (!(await mayConnect(hostId)))
        return res.status(404).json({ error: "Host not found" });
      const [defaultWorkspace, named, recent] = await Promise.all([
        ctx.settings.getHost<string>(hostId, "defaultWorkspace"),
        ctx.settings.getHost<string>(hostId, "workspaces"),
        history.list(ownerId, hostId),
      ]);
      return res.json({
        default: defaultWorkspace || "~",
        named: parseWorkspaces(named).entries,
        recent,
      });
    } catch (err) {
      ctx.log.error(
        `vscode workspaces lookup failed: ${(err as Error).message}`,
      );
      return res.status(500).json({ error: "Failed to load workspaces" });
    }
  });

  /**
   * @openapi
   * /plugin-api/termix-vscode/session/{id}/stop:
   *   post:
   *     summary: Stop a session and its remote code-server
   *     tags:
   *       - VS Code
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: string
   *     responses:
   *       200:
   *         description: Stopped
   *       404:
   *         description: Not a session of the signed-in user
   */
  router.post("/session/:id/stop", mayUse, async (req, res) => {
    const { id } = req.params;
    if (
      !isSessionId(id) ||
      !sessionManager.getSessionFor(id, ctx.currentActor())
    ) {
      return res.status(404).json({ error: "Session not found" });
    }
    try {
      await sessionManager.stopSession(id);
    } catch (err) {
      ctx.log.warn(`vscode session stop failed: ${(err as Error).message}`);
    }
    return res.json({ success: true });
  });

  /**
   * @openapi
   * /plugin-api/termix-vscode/session/{id}/open:
   *   get:
   *     summary: Open a session's VS Code page
   *     description: Redirects the session's owner to the page's own address, which carries a ticket for this session only.
   *     tags:
   *       - VS Code
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: string
   *     responses:
   *       303:
   *         description: The page's address
   *       403:
   *         description: Without the use permission, or with an API key instead of a login
   *       404:
   *         description: Not a session of the signed-in user
   */
  router.get("/session/:id/open", mayUse, inPerson, (req, res) => {
    const id = req.params.id;
    const session = isSessionId(id)
      ? sessionManager.getSessionFor(id, ctx.currentActor())
      : undefined;
    if (!session) {
      sendText(asResponse(res), 404, "Session expired or does not exist");
      return;
    }
    sessionManager.touch(session);
    // Core put a token for this plugin's routes in the frame's URL; leaving
    // through a redirect keeps it out of reach of the page the host serves.
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Location", `../../s/${session.ticket}/`);
    res.status(303).end();
  });

  // code-server's own web app. The page is sandboxed and has no login to send,
  // so core lets these through and the ticket decides.
  router.use("/s/:ticket", (req, res) => {
    const request = req as unknown as IncomingMessage;
    const response = asResponse(res);
    res.setHeader("Content-Security-Policy", SANDBOX_CSP);
    res.setHeader("Referrer-Policy", "no-referrer");
    const session = sessionManager.getSessionByTicket(req.params.ticket);
    if (!session) {
      sendText(response, 404, "Session expired or does not exist");
      return;
    }

    const path = req.url.split("?")[0];
    // code-server's relative URLs need the trailing slash on the base.
    if (path === "/" && !req.originalUrl.split("?")[0].endsWith("/")) {
      res.setHeader("Location", `${session.ticket}/`);
      res.status(301).end();
      return;
    }
    if (path === PAGE_SHIM_PATH) {
      res.setHeader("Content-Type", "application/javascript; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(PAGE_SHIM_SOURCE);
      return;
    }
    let cancel = () => {};
    const done = sessionManager.track(session, () => cancel());
    if (!done) {
      sendText(response, 503, "Too many open requests");
      return;
    }
    response.once("finish", done);
    response.once("close", done);
    cancel = forwardHttp(request, response, session, log);
  });

  // The page's sockets arrive here through the shim, with the ticket and the
  // path code-server asked for in the query. A sandboxed page has no login.
  ctx.ws.upgrade(
    WS_ROUTE,
    async (request, socket, head) => {
      const req = request as IncomingMessage;
      const duplex = socket as Duplex;
      try {
        const query = new URL(req.url ?? "", "http://localhost").searchParams;
        const ticket = query.get("ticket");
        const path = query.get("path") ?? "";
        const session = sessionManager.getSessionByTicket(ticket);
        if (
          !session ||
          !path.startsWith("/") ||
          path.startsWith("//") ||
          /[\u0000-\u001f\u007f\s]/.test(path) ||
          !(await ctx.rbac.hasFor(session.ownerId, "use")) ||
          // It may have been stopped while the permission was checked.
          !sessionManager.getSessionByTicket(ticket)
        ) {
          duplex.end(SOCKET_REFUSED);
          return;
        }
        const done = sessionManager.track(session, () => duplex.destroy());
        if (!done) {
          duplex.destroy();
          return;
        }
        duplex.once("close", done);
        forwardUpgrade(req, duplex, head as Buffer, session, path, log);
      } catch (err) {
        log(`vscode websocket upgrade failed: ${(err as Error).message}`);
        duplex.destroy();
      }
    },
    { public: true },
  );
}

function asResponse(res: unknown): ServerResponse {
  return res as ServerResponse;
}
