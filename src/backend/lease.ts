import { viaApiKey, type PluginContext } from "@termix-ssh/plugin-sdk/backend";
import { isSessionId } from "./remote-scripts.js";
import {
  ACCESS_ENDED,
  SESSION_ENDED,
  type VSCodeSessionManager,
} from "./session-manager.js";

export const LEASE_ROUTE = "/lease";
const CHECK_INTERVAL_MS = 15_000;
/** Checks in a row without an answer before the tab counts as gone. */
const MAX_UNANSWERED = 2;

interface LeaseSocket {
  send: (data: string) => void;
  close: (code: number, reason: string) => void;
  terminate: () => void;
  on: (event: string, listener: (code: number) => void) => void;
}

/**
 * The tab's control socket. The page itself is served without a login, so this
 * socket, which core opens only for a signed-in user and closes with the login,
 * is what keeps a session's ticket good.
 */
export function serveLeases(
  ctx: PluginContext,
  sessionManager: VSCodeSessionManager,
): void {
  ctx.ws.route(LEASE_ROUTE, (connection) => {
    const socket = connection.socket as LeaseSocket;
    if (viaApiKey(connection)) {
      socket.close(ACCESS_ENDED, "Not for API keys");
      return;
    }
    const { url } = connection.request as { url?: string };
    const id = new URL(url ?? "", "http://localhost").searchParams.get(
      "session",
    );
    const session = isSessionId(id)
      ? sessionManager.getSessionFor(id, connection.userId)
      : undefined;
    if (!session) {
      socket.close(SESSION_ENDED, "Session ended");
      return;
    }

    let unanswered = 0;
    let open = true;
    const end = (code: number) => {
      if (!open) return;
      open = false;
      clearInterval(timer);
      sessionManager.detachLease(session, socket, code);
    };
    const lose = () => {
      end(1006);
      socket.terminate();
    };
    const check = async () => {
      if (unanswered >= MAX_UNANSWERED) return lose();
      unanswered++;
      let allowed: boolean;
      try {
        allowed =
          (await ctx.rbac.has("use")) &&
          (await ctx.hosts.checkAccess(session.hostId, "connect")).hasAccess;
      } catch (err) {
        ctx.log.warn(`vscode access check failed: ${(err as Error).message}`);
        return lose();
      }
      if (!open) return;
      if (!allowed) {
        socket.close(ACCESS_ENDED, "Session ended");
        await sessionManager.stopSession(session.sessionId, ACCESS_ENDED);
        return;
      }
      // Only a check that passed gives access, or reconnecting would renew it.
      if (sessionManager.attachLease(session, socket)) socket.send("ping");
      else socket.close(SESSION_ENDED, "Session ended");
    };

    socket.on("message", () => (unanswered = 0));
    socket.on("close", end);
    const timer = setInterval(() => void check(), CHECK_INTERVAL_MS);
    void check();
  });
}
