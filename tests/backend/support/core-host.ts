/**
 * A stand-in for the parts of Termix core a plugin's HTTP and socket routes
 * pass through. The logic mirrors core 26.12.2 (src/backend/plugins/http.ts,
 * plugins/ws.ts, plugins/sandbox/bridge.ts, utils/auth-manager.ts):
 *
 *   - /plugin-api/<id>/… is dispatched through `app.use("/plugin-api")` and
 *     `router.use("/:pluginId")`, behind a cookie/Bearer login check that sets
 *     the acting user. A sandboxed frame's first GET logs in with `_frameToken`,
 *     which core strips, and a declared public path needs no login at all;
 *   - the plugin process sees paths from its own router down, without Termix's
 *     login headers;
 *   - /plugin-ws/<id>/<path> matches a registered path EXACTLY (no params, no
 *     wildcards), authenticates unless it is public, and hands over the raw
 *     upgrade plus the user id.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import express from "express";
import type { Request, Response, NextFunction, Router } from "express";
import { WebSocketServer, type WebSocket } from "ws";
import { createMockCtx } from "@termix-ssh/plugin-sdk/testing";
import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import manifest from "../../../manifest.json" with { type: "json" };
import type { FakeSshServer } from "./fake-ssh.js";

type RawUpgrade = (
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  userId: string,
) => void;

export interface CoreHostOptions {
  ssh: FakeSshServer;
  /** token -> user id. A cookie `jwt=<token>` authenticates as that user. */
  users: Record<string, string>;
  /** API key token -> user id. `Authorization: Bearer <token>` acts as that user. */
  apiKeys?: Record<string, string>;
  /** user id -> short permission names held. Missing = everything. */
  permissions?: Record<string, string[]>;
  /** host-scope plugin settings, keyed "<hostId>:<key>". */
  hostSettings?: Record<string, string>;
  /** Host ids the actor may connect to. Defaults to every id. */
  knownHosts?: number[];
  /** Called with the ctx, once, to run the plugin's own activate. */
  activate: (ctx: PluginContext) => Promise<void> | void;
}

export interface CoreHost {
  baseUrl: string;
  host: string;
  ctx: PluginContext;
  server: http.Server;
  wsPaths: () => string[];
  runScheduled: () => Promise<void>;
  scheduledCount: () => number;
  /** Ends a login: core closes the sockets it opened with 1008, and cuts one that never answers. */
  endLogin: (token: string) => void;
  /** Runs what the plugin registered with ctx.settings.onValidate("host"). */
  validateHostSettings: (
    values: Record<string, unknown>,
  ) => Promise<Record<string, string>>;
  disposeAll: () => Promise<void>;
  close: () => Promise<void>;
}

function cookieOriginAllowed(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (req.headers["sec-fetch-site"] === "same-origin") return true;
  try {
    return (
      new URL(origin).host.toLowerCase() ===
      String(req.headers.host ?? "").toLowerCase()
    );
  } catch {
    return false;
  }
}

function tokenFromUpgrade(req: http.IncomingMessage): string | undefined {
  const cookie = req.headers.cookie;
  if (cookie && cookieOriginAllowed(req)) {
    const match = cookie.match(/(?:^|;\s*)jwt=([^;]+)/);
    if (match) return decodeURIComponent(match[1]);
  }
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) return auth.slice(7);
  const protocol = String(req.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((value) => value.trim())
    .find((value) => value.startsWith("termix.jwt."));
  return protocol?.slice("termix.jwt.".length);
}

export async function startCoreHost(
  options: CoreHostOptions,
): Promise<CoreHost> {
  const actor = new AsyncLocalStorage<string>();
  let innerRouter: Router | null = null;
  let publicPaths: RegExp[] = [];

  const mock = createMockCtx({
    pluginId: manifest.id,
    manifest: manifest as never,
    capabilities: manifest.capabilities as never,
    router: () => (innerRouter = express.Router()),
    baseUrl: "http://placeholder",
    sandbox: true,
  } as never);

  const loginSockets = new Map<string, Set<WebSocket>>();
  const sockets = new WebSocketServer({ noServer: true });
  const knowsHost = (hostId: number) =>
    !options.knownHosts || options.knownHosts.includes(hostId);

  const heldBy = (userId: string, permission: string) => {
    const held = options.permissions?.[userId];
    return held === undefined || held.includes(permission);
  };

  // The real ctx would run these against core; here they read the harness.
  const ctx = Object.assign(Object.create(mock.ctx), {
    currentActor: () => actor.getStore(),
    http: {
      ...mock.ctx.http,
      router: (routerOptions?: { public?: readonly string[] }) => {
        publicPaths = (routerOptions?.public ?? []).map(
          (path) =>
            new RegExp(
              `^${path.replace(/:[^/]+/g, "[^/]+").replace(/\/\*$/, "(?:/.*)?")}$`,
            ),
        );
        return mock.ctx.http.router(routerOptions as never);
      },
      baseUrl: (req: Request) => `http://${req.headers.host}`,
    },
    rbac: {
      ...mock.ctx.rbac,
      has: async (permission: string) =>
        heldBy(actor.getStore() ?? "", permission),
      hasFor: async (userId: string, permission: string) =>
        heldBy(userId, permission),
      require:
        (permission: string) =>
        (req: Request, res: Response, next: NextFunction) => {
          const userId = actor.getStore();
          if (userId && heldBy(userId, permission)) return next();
          res.status(403).json({ error: "Forbidden" });
        },
    },
    hosts: {
      ...mock.ctx.hosts,
      checkAccess: async (hostId: number) => ({
        hasAccess: knowsHost(hostId),
      }),
    },
    settings: {
      ...mock.ctx.settings,
      getHost: async (hostId: number | string, key: string) =>
        options.hostSettings?.[`${hostId}:${key}`],
    },
    ssh: {
      ...mock.ctx.ssh,
      connect: async () => options.ssh.connect(),
    },
  }) as PluginContext;

  await options.activate(ctx);
  if (!innerRouter) throw new Error("plugin did not call ctx.http.router()");

  const pluginProcess = express();
  pluginProcess.use(innerRouter);

  const dispatcher = express.Router();
  dispatcher.use("/:pluginId", (req, res) => {
    if (req.params.pluginId !== manifest.id) return void res.status(404).end();
    const url = new URL(req.url, "http://core");
    let token = req.headers.cookie?.match(/(?:^|;\s*)jwt=([^;]+)/)?.[1];
    if (!token && req.method === "GET") {
      token = url.searchParams.get("_frameToken") ?? undefined;
      url.searchParams.delete("_frameToken");
    }
    const isPublic = publicPaths.some((path) => path.test(url.pathname));
    const key = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const keyOwner = key ? options.apiKeys?.[key] : undefined;
    const userId =
      keyOwner ??
      (token ? options.users[decodeURIComponent(token)] : undefined);
    if (keyOwner && !isPublic) Object.assign(req, { apiKeyId: key });
    if (!isPublic && !userId)
      return void res
        .status(401)
        .json({ error: "Missing authentication token" });
    delete req.headers.cookie;
    delete req.headers.authorization;
    res.setHeader("Content-Security-Policy", "frame-ancestors 'self'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.headers.origin === "null")
      res.setHeader("Access-Control-Allow-Origin", "null");
    if (!isPublic) req.url = url.pathname + url.search;
    req.originalUrl = req.url;
    req.baseUrl = "";
    const run = () => pluginProcess(req, res);
    if (isPublic) actor.exit(run);
    else actor.run(userId!, run);
  });
  const app = express();
  app.use("/plugin-api", dispatcher);
  app.get("/", (_req, res) => void res.type("html").send("<!doctype html>"));

  const server = http.createServer(app);
  server.on("upgrade", (req, socket, head) => {
    const reject = (status: number) => {
      socket.write(`HTTP/1.1 ${status} X\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    const pathname = (req.url ?? "").split("?")[0];
    const match = /^\/plugin-ws\/([^/]+)(\/.+)$/.exec(pathname);
    const route =
      match && match[1] === manifest.id
        ? mock.wsRoutes.find((candidate) => candidate.path === match[2])
        : undefined;
    if (!route) return reject(404);

    const token = tokenFromUpgrade(req);
    const keyOwner = token ? options.apiKeys?.[token] : undefined;
    const userId = keyOwner ?? (token ? options.users[token] : undefined);
    const isPublic = route.options?.public === true;
    if (!isPublic && !userId) return reject(401);
    delete req.headers.cookie;
    delete req.headers.authorization;

    if (route.handler) {
      const { handler } = route;
      sockets.handleUpgrade(req, socket, head, (ws) => {
        const open = loginSockets.get(token!) ?? new Set();
        loginSockets.set(token!, open.add(ws));
        ws.once("close", () => open.delete(ws));
        actor.run(
          userId!,
          () =>
            void handler({
              userId: userId!,
              socket: ws,
              request: { url: req.url },
              ...(keyOwner ? { apiKeyId: token } : {}),
            } as never),
        );
      });
      return;
    }
    const upgrade = route.upgrade as unknown as RawUpgrade;
    if (isPublic) actor.exit(() => upgrade(req, socket, head, ""));
    else actor.run(userId!, () => upgrade(req, socket, head, userId!));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    host: `127.0.0.1:${port}`,
    ctx,
    server,
    wsPaths: () => mock.wsRoutes.map((route) => route.path),
    endLogin: (token) => {
      delete options.users[token];
      for (const ws of loginSockets.get(token) ?? []) {
        ws.close(1008);
        setTimeout(() => ws.terminate(), 2000).unref();
      }
    },
    validateHostSettings: (values) =>
      mock.validateSettings("host", values, { hostId: 1 }),
    runScheduled: () => mock.runScheduled(),
    scheduledCount: () => mock.scheduled.length,
    disposeAll: async () => {
      for (const dispose of mock.disposals) await dispose();
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
