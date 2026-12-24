import type { Router } from "express";
import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import { parseWorkspaces } from "../shared/workspaces.js";
import { VSCodeSessionManager } from "./session-manager.js";
import { serveLeases } from "./lease.js";
import { createProxyRouter, PUBLIC_ROUTES } from "./proxy-router.js";

const HEARTBEAT_INTERVAL_MS = 60_000;
const REAP_INTERVAL_MS = 60_000;
/** A session with no open socket and no request for this long is stopped. */
const IDLE_TIMEOUT_MS = 15 * 60_000;
const SWEEP_INTERVAL_MS = 1000;
/** Per client address and minute. One page load makes about 20 requests. */
const PAGE_RATE_LIMIT = 600;

export async function activate(ctx: PluginContext) {
  const sessionManager = new VSCodeSessionManager();

  // rawBody: proxied requests (uploads into the workspace) must reach
  // code-server unparsed, so the start route reads its own small JSON body.
  const router = ctx.http.router<Router>({
    rawBody: true,
    public: PUBLIC_ROUTES,
    publicRateLimit: PAGE_RATE_LIMIT,
  });
  createProxyRouter(ctx, router, sessionManager);
  serveLeases(ctx, sessionManager);

  // Say what is wrong with the list before the host editor saves it.
  ctx.settings.onValidate("host", (values) => {
    const { errors } = parseWorkspaces(values.workspaces);
    return errors.length > 0 ? { workspaces: errors[0] } : undefined;
  });

  // Timers made through ctx.schedule stop on deactivate and never overlap.
  ctx.schedule.every(
    HEARTBEAT_INTERVAL_MS,
    () => sessionManager.heartbeatAll(),
    { id: "heartbeat" },
  );
  ctx.schedule.every(
    REAP_INTERVAL_MS,
    async () => {
      const reaped = await sessionManager.reapIdle(IDLE_TIMEOUT_MS);
      if (reaped.length > 0)
        ctx.log.info(`stopped ${reaped.length} idle VS Code session(s)`);
    },
    { id: "reap" },
  );

  // Deadlines are seconds long and need nothing from core until one is due.
  const sweep = setInterval(
    () => void sessionManager.sweep(),
    SWEEP_INTERVAL_MS,
  );

  ctx.disposables.add(() => {
    clearInterval(sweep);
    return sessionManager.disposeAll();
  });
}

export async function deactivate() {
  // Everything registered through ctx is disposed by core.
}
