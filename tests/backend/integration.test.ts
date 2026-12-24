import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  symlinkSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { activate } from "../../src/backend/index.js";
import {
  createProxyRouter,
  PUBLIC_ROUTES,
} from "../../src/backend/proxy-router.js";
import { SANDBOX_CSP } from "../../src/backend/proxy.js";
import { VSCodeSessionManager } from "../../src/backend/session-manager.js";
import { LEASE_ROUTE } from "../../src/backend/lease.js";
import { WS_ROUTE } from "../../src/backend/page-shim.js";
import { startCoreHost, type CoreHost } from "./support/core-host.js";
import { FakeSshServer } from "./support/fake-ssh.js";

// Each test starts real processes over SSH; allow for a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

const STUB = path.resolve(import.meta.dirname, "support/stub-code-server");
const USERS: Record<string, string> = {
  "tok-alice": "alice",
  "tok-bob": "bob",
  "tok-nouse": "carol",
  "tok-dave": "dave",
};
const PERMISSIONS: Record<string, string[]> = { carol: [] };
const PLUGIN = "/plugin-api/termix-vscode";

let home: string;
let ssh: FakeSshServer;
let core: CoreHost;

const sessionsDir = () => path.join(home, ".termix", "vscode");
const liveSessions = () =>
  existsSync(sessionsDir()) ? readdirSync(sessionsDir()) : [];

async function call(
  host: CoreHost,
  user: string | null,
  route: string,
  init: RequestInit & { headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (user) headers.Cookie = `jwt=${user}`;
  return fetch(`${host.baseUrl}${route}`, {
    redirect: "manual",
    ...init,
    headers,
  });
}

async function start(
  host: CoreHost,
  user = "tok-alice",
  body: unknown = { hostId: 1 },
) {
  const res = await call(host, user, `${PLUGIN}/session/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { res, data: (await res.json()) as Record<string, string> };
}

/** The page's own path, as the tab's iframe gets it from the open route. */
async function pagePath(host: CoreHost, user: string, sessionId: string) {
  const res = await call(host, user, `${PLUGIN}/session/${sessionId}/open`);
  expect(res.status).toBe(303);
  return new URL(
    res.headers.get("location")!,
    `http://x${PLUGIN}/session/${sessionId}/open`,
  ).pathname;
}

function openSocket(
  host: CoreHost,
  query: string,
  headers: Record<string, string>,
) {
  const ws = new WebSocket(
    `ws://${host.host}/plugin-ws/termix-vscode${WS_ROUTE}${query}`,
    { headers },
  );
  const messages: string[] = [];
  ws.on("message", (data) => messages.push(String(data)));
  const opened = new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
    ws.once("unexpected-response", (_req, res) =>
      reject(new Error(`HTTP ${res.statusCode}`)),
    );
  });
  opened.catch(() => undefined); // callers that expect a refusal await it themselves
  const closed = new Promise<void>((resolve) =>
    ws.once("close", () => resolve()),
  );
  return { ws, messages, opened, closed };
}

const waitFor = async (predicate: () => boolean, ms = 8000) => {
  for (let waited = 0; !predicate() && waited < ms; waited += 50)
    await new Promise((r) => setTimeout(r, 50));
  return predicate();
};

beforeAll(async () => {
  home = mkdtempSync(path.join(tmpdir(), "vsc-int-"));
  mkdirSync(path.join(home, "proj"));
  writeFileSync(path.join(home, "proj", "app.code-workspace"), "{}");
  writeFileSync(path.join(home, "notes.txt"), "hi");
  mkdirSync(path.join(home, "other"));
  ssh = new FakeSshServer(home);
  await ssh.listen();
  core = await startCoreHost({
    ssh,
    users: USERS,
    apiKeys: { "key-alice": "alice" },
    permissions: PERMISSIONS,
    knownHosts: [1],
    hostSettings: {
      "1:vscodePath": STUB,
      "1:defaultWorkspace": "~",
      "1:workspaces":
        "Proj = ~/proj\nNotes = ~/notes.txt\n# comment\nbad line =",
    },
    activate,
  });
}, 30_000);

afterAll(async () => {
  await core.disposeAll();
  // Whatever a failing test left running on the "host" must not outlive the suite.
  for (const id of liveSessions()) {
    const pid = path.join(sessionsDir(), id, "server.pid");
    if (existsSync(pid)) {
      const { RemoteScripts } =
        await import("../../src/backend/remote-scripts.js");
      spawnSync("sh", ["-s"], {
        input: RemoteScripts.terminateSession(id),
        env: { PATH: process.env.PATH, HOME: home },
      });
    }
  }
  await core.close();
  await ssh.close();
});

describe("registration against core's routing rules", () => {
  test("the socket routes are exact paths (core matches exactly)", () => {
    expect(core.wsPaths()).toEqual([WS_ROUTE, LEASE_ROUTE]);
  });

  test("activation schedules the heartbeat and the idle reaper", () => {
    expect(core.scheduledCount()).toBe(2);
  });
});

describe("a session end to end", () => {
  let sessionId: string;
  let ticket: string;
  let root: string;
  // A sandboxed page: no login of its own.
  const get = (path: string, headers: Record<string, string> = {}) =>
    call(core, null, path, { headers });
  const DOCUMENT = { Accept: "text/html", "Sec-Fetch-Dest": "iframe" };
  const query = (path: string, ticketValue = ticket) =>
    `?ticket=${ticketValue}&path=${encodeURIComponent(path)}`;

  test("start launches the stub over SSH and returns the route the tab frames", async () => {
    const { res, data } = await start(core);
    expect(res.status).toBe(200);
    sessionId = data.sessionId;
    expect(sessionId).toMatch(/^[0-9a-f]{16}$/);
    expect(data.iframeUrl).toBe(
      `${core.baseUrl}${PLUGIN}/session/${sessionId}/open`,
    );
    expect(liveSessions()).toContain(sessionId);
  });

  test("open sends the owner to the ticket, without the frame's token", async () => {
    const res = await get(
      `${PLUGIN}/session/${sessionId}/open?_frameToken=tok-alice`,
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toMatch(/^\.\.\/\.\.\/s\/[\w-]{43}\/$/);
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cache-control")).toBe("no-store");
    root = await pagePath(core, "tok-alice", sessionId);
    ticket = root.split("/").at(-2)!;
    expect(root).toBe(`${PLUGIN}/s/${ticket}/`);
    expect(ticket).not.toContain(sessionId);
  });

  test("the page comes back uncompressed with the shim ahead of code-server's scripts", async () => {
    const res = await get(root, { ...DOCUMENT, "Accept-Encoding": "gzip" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBeNull();
    const page = await res.text();
    expect(page.indexOf("_termix/page-shim.js")).toBeGreaterThan(-1);
    expect(page.indexOf("_termix/page-shim.js")).toBeLessThan(
      page.indexOf("new WebSocket"),
    );
    expect(Number(res.headers.get("content-length"))).toBe(
      Buffer.byteLength(page),
    );
  });

  test("every answer is sandboxed away from Termix's origin and sets no cookie", async () => {
    expect(SANDBOX_CSP).toMatch(/^sandbox /);
    expect(SANDBOX_CSP).not.toContain("allow-same-origin");
    for (const path of [
      "",
      "asset.js",
      "redirect",
      "echo",
      "missing",
      "_termix/page-shim.js",
    ]) {
      const res = await get(root + path, DOCUMENT);
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp, path).toContain(SANDBOX_CSP);
      expect(csp, path).not.toContain("frame-ancestors");
      expect(res.headers.getSetCookie(), path).toEqual([]);
    }
    const unknown = await get(`${PLUGIN}/s/${"x".repeat(43)}/`, DOCUMENT);
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("content-security-policy")).toBe(SANDBOX_CSP);
    const noSlash = await get(root.slice(0, -1));
    expect(noSlash.headers.get("content-security-policy")).toBe(SANDBOX_CSP);
  });

  test("only headers a page needs come from the host, on every kind of answer", async () => {
    const allowed = new Set([
      // Added on the way: by Node, by core and by the plugin.
      "connection",
      "date",
      "keep-alive",
      "transfer-encoding",
      "x-powered-by",
      "x-content-type-options",
      "referrer-policy",
      "content-security-policy",
      "cache-control",
      "content-length",
      "content-type",
      "content-encoding",
      "location",
    ]);
    for (const path of ["", "asset.js", "redirect", "echo", "missing"]) {
      const res = await get(root + path, {
        ...DOCUMENT,
        "Accept-Encoding": "gzip",
      });
      const extra = [...res.headers.keys()].filter(
        (name) => !allowed.has(name),
      );
      expect(extra, path).toEqual([]);
    }
  });

  test("a socket's 101 is written by the plugin, so the host cannot set a cookie with it", async () => {
    const ws = new WebSocket(
      `ws://${core.host}/plugin-ws/termix-vscode${WS_ROUTE}${query("/x")}`,
      { headers: { Origin: "null" } },
    );
    const response = await new Promise<IncomingMessage>((resolve, reject) =>
      ws.once("upgrade", resolve).once("error", reject),
    );
    expect(Object.keys(response.headers).sort()).toEqual([
      "connection",
      "sec-websocket-accept",
      "upgrade",
    ]);
    ws.close();
  });

  test("the shim script is served, and a missing trailing slash is redirected", async () => {
    const shim = await get(`${root}_termix/page-shim.js`);
    expect(shim.status).toBe(200);
    expect(shim.headers.get("content-type")).toContain("javascript");
    expect(await shim.text()).toContain("/plugin-ws/");

    const redirect = await get(root.slice(0, -1));
    expect(redirect.status).toBe(301);
    expect(redirect.headers.get("location")).toBe(`${ticket}/`);
  });

  test("non-document requests stream through untouched", async () => {
    expect(await (await get(`${root}asset.js`)).text()).toBe("// asset");
  });

  test("redirects stay under the ticket", async () => {
    const absolute = await get(`${root}redirect`);
    expect(absolute.headers.get("location")).toBe("./landing");
    const relative = await get(`${root}rel`);
    expect(relative.headers.get("location")).toBe("./landed?x=1");
  });

  test("code-server sees its own address and nothing of Termix's", async () => {
    const res = await get(`${root}echo`, {
      Authorization: "Bearer secret-token",
      Cookie: "jwt=tok-alice; other=1",
      Origin: "null",
      Referer: "http://termix/",
      "X-Forwarded-Host": "termix.example",
      "X-Forwarded-Port": "8443",
      "Cf-Access-Jwt-Assertion": "identity",
      "X-Auth-Request-Access-Token": "identity",
      "Remote-User": "alice",
      "User-Agent": "a browser",
    });
    const seen = (await res.json()) as { headers: Record<string, string> };
    expect(seen.headers.host).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(seen.headers.host).not.toBe(core.host);
    expect(seen.headers["user-agent"]).toBe("a browser");
    expect(
      Object.keys(seen.headers).filter(
        (name) => !/^accept|^user-agent$/.test(name),
      ),
    ).toEqual(["host", "cookie", "connection"]);
    expect(seen.headers.cookie).toMatch(/^stub-session=[0-9a-f]{64}$/);
  });

  test("other users of the host get nothing from code-server's port", async () => {
    const args = (await (await get(`${root}args`)).json()) as string[];
    const address = args[args.indexOf("--bind-addr") + 1];
    const direct = await fetch(`http://${address}/args`, {
      redirect: "manual",
    });
    expect(direct.status).toBe(302);
    expect(direct.headers.get("location")).toBe("./login");
    const ws = new WebSocket(`ws://${address}/x`);
    await expect(
      new Promise((resolve, reject) =>
        ws.once("open", resolve).once("error", reject),
      ),
    ).rejects.toThrow(/401/);
  });

  test("a large upload reaches code-server unparsed", async () => {
    const body = Buffer.alloc(3 * 1024 * 1024, 1);
    const res = await call(core, null, `${root}upload`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body,
    });
    expect(await res.text()).toBe(String(body.length));
  });

  test("a sandboxed page's socket reaches code-server's path and echoes", async () => {
    const { ws, messages, opened } = openSocket(
      core,
      query("/stable-abc/socket?token=1&q=%2F"),
      { Origin: "null" },
    );
    await opened;
    ws.send("ping");
    expect(await waitFor(() => messages.includes("echo:ping"))).toBe(true);
    expect(messages[0]).toBe("path:/stable-abc/socket?token=1&q=%2F");
    const seen = JSON.parse(messages[1].slice("seen:".length));
    expect(seen).toEqual({
      cookie: expect.stringMatching(/^stub-session=/),
      protocol: null,
    });
    ws.close();
  });

  test("another user or no login gets no ticket and cannot stop the session", async () => {
    const open = `${PLUGIN}/session/${sessionId}/open`;
    const bob = await call(core, "tok-bob", open);
    expect(bob.status).toBe(404);
    expect(bob.headers.get("location")).toBeNull();
    expect((await call(core, "tok-nouse", open)).status).toBe(403);
    expect((await call(core, null, open)).status).toBe(401);
    expect(
      (
        await call(core, "tok-bob", `${PLUGIN}/session/${sessionId}/stop`, {
          method: "POST",
        })
      ).status,
    ).toBe(404);
  });

  test("a login does not stand in for the ticket, nor does the session id", async () => {
    for (const guess of [sessionId, "x".repeat(43), "..%2F.."]) {
      const page = await call(core, "tok-alice", `${PLUGIN}/s/${guess}/`);
      expect(page.status, guess).toBe(404);
    }
    const socket = openSocket(core, query("/x", sessionId), {
      Cookie: "jwt=tok-alice",
      Origin: core.baseUrl,
    });
    await expect(socket.opened).rejects.toThrow();
  });

  test("socket requests with a bad path or ticket are refused", async () => {
    await expect(openSocket(core, "", {}).opened).rejects.toThrow("HTTP 404");
    for (const bad of [
      `?ticket=${ticket}&path=x`,
      `?ticket=${ticket}&path=%2F%2Fevil`,
      `?ticket=${ticket}&path=%2Fa%0d%0ab`,
      `?ticket=${ticket}`,
      `?ticket=${"0".repeat(43)}&path=%2Fx`,
      "",
    ]) {
      const attempt = openSocket(core, bad, { Origin: "null" });
      attempt.ws.on("error", () => undefined);
      await Promise.race([
        attempt.closed,
        attempt.opened.then(() => assert.fail(`opened for ${bad}`)),
      ]).catch((error) => {
        if (error?.code === "ERR_ASSERTION") throw error;
      });
    }
  });

  test("stop ends the remote server, the socket, the ticket and the SSH connection", async () => {
    const live = openSocket(core, query("/stable-abc/socket"), {
      Origin: "null",
    });
    await live.opened;
    const clientsBefore = ssh.clients.size;

    const res = await call(
      core,
      "tok-alice",
      `${PLUGIN}/session/${sessionId}/stop`,
      { method: "POST" },
    );
    expect(res.status).toBe(200);

    await live.closed;
    expect(liveSessions()).not.toContain(sessionId);
    expect(await waitFor(() => ssh.clients.size === clientsBefore - 1)).toBe(
      true,
    );
    expect((await get(root)).status).toBe(404);
  });
});

describe("the tab's control socket", () => {
  function lease(token: string, sessionId: string) {
    const ws = new WebSocket(
      `ws://${core.host}/plugin-ws/termix-vscode${LEASE_ROUTE}?session=${sessionId}`,
      { headers: { Cookie: `jwt=${token}`, Origin: core.baseUrl } },
    );
    ws.on("error", () => undefined);
    ws.on("message", () => ws.send("pong"));
    const closed = new Promise<number>((resolve) => ws.once("close", resolve));
    return { ws, closed };
  }

  test("a logout ends the page, its sockets and the remote server at once", async () => {
    USERS["tok-erin"] = "erin";
    const { data } = await start(core, "tok-erin");
    const root = await pagePath(core, "tok-erin", data.sessionId);
    const held = lease("tok-erin", data.sessionId);
    await new Promise((resolve) => held.ws.once("message", resolve));
    const page = openSocket(
      core,
      `?ticket=${root.split("/").at(-2)}&path=%2Fx`,
      { Origin: "null" },
    );
    await page.opened;

    const before = Date.now();
    core.endLogin("tok-erin");
    expect(await held.closed).toBe(1008);
    await page.closed;
    expect((await call(core, null, `${root}echo`)).status).toBe(404);
    expect(Date.now() - before).toBeLessThan(2000);
    expect(await waitFor(() => !liveSessions().includes(data.sessionId))).toBe(
      true,
    );
  });

  test("a browser that never answers the logout is cut off all the same", async () => {
    USERS["tok-frank"] = "frank";
    const { data } = await start(core, "tok-frank");
    const root = await pagePath(core, "tok-frank", data.sessionId);
    const held = lease("tok-frank", data.sessionId);
    await new Promise((resolve) => held.ws.once("message", resolve));
    const page = openSocket(
      core,
      `?ticket=${root.split("/").at(-2)}&path=%2Fx`,
      { Origin: "null" },
    );
    await page.opened;
    const endless = await call(core, null, `${root}endless`);
    const reading = endless.arrayBuffer().then(
      () => "ended",
      () => "ended",
    );

    (held.ws as unknown as { _socket: { pause: () => void } })._socket.pause();
    const before = Date.now();
    core.endLogin("tok-frank");
    await page.closed;
    expect(await reading).toBe("ended");
    expect((await call(core, null, `${root}echo`)).status).toBe(404);
    expect(Date.now() - before).toBeLessThan(14_000);
    held.ws.terminate();
    USERS["tok-frank"] = "frank";
    await call(core, "tok-frank", `${PLUGIN}/session/${data.sessionId}/stop`, {
      method: "POST",
    });
  });

  test("a user who lost the use permission gets no new socket, even with a good ticket", async () => {
    USERS["tok-grace"] = "grace";
    const { data } = await start(core, "tok-grace");
    const root = await pagePath(core, "tok-grace", data.sessionId);
    const query = `?ticket=${root.split("/").at(-2)}&path=%2Fx`;
    PERMISSIONS.grace = [];
    const denied = openSocket(core, query, { Origin: "null" });
    await expect(denied.opened).rejects.toThrow();
    delete PERMISSIONS.grace;
    const allowed = openSocket(core, query, { Origin: "null" });
    await allowed.opened;
    await call(core, "tok-grace", `${PLUGIN}/session/${data.sessionId}/stop`, {
      method: "POST",
    });
  });

  test("another user cannot hold the session, and learns nothing more than that", async () => {
    const { data } = await start(core);
    expect(await lease("tok-bob", data.sessionId).closed).toBe(4404);
    expect(await lease("tok-alice", "0123456789abcdef").closed).toBe(4404);
    await call(core, "tok-alice", `${PLUGIN}/session/${data.sessionId}/stop`, {
      method: "POST",
    });
  });

  test("an API key can neither start, open nor hold a session, also not its own user's", async () => {
    const headers = { Authorization: "Bearer key-alice" };
    const list = await call(core, null, `${PLUGIN}/workspaces/1`, { headers });
    expect(list.status).toBe(200);
    const connections = ssh.clients.size;
    const refused = await call(core, null, `${PLUGIN}/session/start`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ hostId: 1 }),
    });
    expect(refused.status).toBe(403);
    expect(ssh.clients.size).toBe(connections);

    const { data } = await start(core);
    const opened = await call(
      core,
      null,
      `${PLUGIN}/session/${data.sessionId}/open`,
      { headers },
    );
    expect(opened.status).toBe(403);
    expect(opened.headers.get("location")).toBeNull();
    const ws = new WebSocket(
      `ws://${core.host}/plugin-ws/termix-vscode${LEASE_ROUTE}?session=${data.sessionId}`,
      { headers },
    );
    expect(await new Promise((resolve) => ws.once("close", resolve))).toBe(
      4403,
    );
    // The person's own session goes on.
    await pagePath(core, "tok-alice", data.sessionId);
    await call(core, "tok-alice", `${PLUGIN}/session/${data.sessionId}/stop`, {
      method: "POST",
    });
  });

  test("stopping the session tells the tab", async () => {
    const { data } = await start(core);
    const held = lease("tok-alice", data.sessionId);
    await new Promise((resolve) => held.ws.once("message", resolve));
    await call(core, "tok-alice", `${PLUGIN}/session/${data.sessionId}/stop`, {
      method: "POST",
    });
    expect(await held.closed).toBe(4404);
  });
});

describe("start validation and authorization", () => {
  test("rejects bad input", async () => {
    for (const body of [
      {},
      { hostId: "x" },
      { hostId: 0 },
      { hostId: 1.5 },
      { hostId: 1, workspacePath: 5 },
      { hostId: 1, workspacePath: "a\0b" },
      { hostId: 1, workspacePath: "x".repeat(5000) },
    ]) {
      expect(
        (await start(core, "tok-alice", body)).res.status,
        JSON.stringify(body).slice(0, 60),
      ).toBe(400);
    }
    const bad = await call(core, "tok-alice", `${PLUGIN}/session/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{nope",
    });
    expect(bad.status).toBe(400);
  });

  test("requires a login and the use permission", async () => {
    expect((await start(core, "")).res.status).toBe(401);
    expect((await start(core, "tok-nouse")).res.status).toBe(403);
  });

  test("a host the user cannot reach is not there for them", async () => {
    const connections = ssh.clients.size;
    const { res } = await start(core, "tok-alice", { hostId: 2 });
    expect(res.status).toBe(404);
    expect(ssh.clients.size).toBe(connections);
  });

  test("a failed launch leaves nothing behind", async () => {
    // A machine running this suite may have its own code-server on PATH; give
    // the host only the tools the scripts need so the probe finds none.
    const bin = mkdtempSync(path.join(tmpdir(), "vsc-bin-"));
    for (const tool of [
      "sh",
      "uname",
      "cat",
      "kill",
      "sleep",
      "find",
      "tail",
      "touch",
      "mkdir",
      "rm",
      "cut",
      "nohup",
      "setsid",
      "awk",
      "python3",
      "curl",
      "nc",
    ]) {
      const found = spawnSync("sh", ["-c", `command -v ${tool}`], {
        encoding: "utf8",
      }).stdout.trim();
      if (found) symlinkSync(found, path.join(bin, tool));
    }
    expect(existsSync(path.join(bin, "code-server"))).toBe(false);

    const before = ssh.clients.size;
    const missing = await startCoreHost({
      ssh,
      users: USERS,
      hostSettings: { "1:vscodePath": "/nonexistent/code-server" },
      activate,
    });
    ssh.path = bin;
    try {
      const { res, data } = await start(missing);
      expect(res.status).toBe(422);
      expect(data.code).toBe("NOT_INSTALLED");
      expect(await waitFor(() => ssh.clients.size <= before)).toBe(true);
      expect(liveSessions()).toEqual([]);
    } finally {
      ssh.path = process.env.PATH;
      await missing.close();
    }
  });
});

describe("limits and lifecycle", () => {
  test("a port another program took before code-server did is given up for a new one", async () => {
    const taken = net.createServer();
    await new Promise<void>((resolve) =>
      taken.listen(0, "127.0.0.1", () => resolve()),
    );
    const { port } = taken.address() as net.AddressInfo;
    const bin = mkdtempSync(path.join(tmpdir(), "vsc-port-"));
    // The launch script asks python3 for a port first; this one's first answer is taken.
    writeFileSync(
      path.join(bin, "python3"),
      `#!/bin/sh
if [ -e "${bin}/asked" ]; then exec node -e 'const s = require("net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })'; fi
: > "${bin}/asked"
echo ${port}
`,
      { mode: 0o755 },
    );
    const before = liveSessions();
    ssh.path = `${bin}:${process.env.PATH}`;
    try {
      const { res, data } = await start(core);
      expect(res.status).toBe(200);
      expect(existsSync(path.join(bin, "asked"))).toBe(true);
      expect(liveSessions()).toEqual([...before, data.sessionId].sort());
      await call(
        core,
        "tok-alice",
        `${PLUGIN}/session/${data.sessionId}/stop`,
        { method: "POST" },
      );
    } finally {
      ssh.path = process.env.PATH;
      taken.close();
    }
  });

  test("a user is capped, and the cap frees up when a session stops", async () => {
    const manager = new VSCodeSessionManager({ maxSessionsPerUser: 2 });
    const capped = await startCoreHost({
      ssh,
      users: USERS,
      hostSettings: { "1:vscodePath": STUB },
      activate: (ctx) =>
        void createProxyRouter(
          ctx,
          ctx.http.router({ rawBody: true, public: PUBLIC_ROUTES }),
          manager,
        ),
    });
    try {
      const first = await start(capped);
      const second = await start(capped);
      expect([first.res.status, second.res.status]).toEqual([200, 200]);
      const third = await start(capped);
      expect(third.res.status).toBe(429);
      expect(third.data.code).toBe("TOO_MANY_SESSIONS");
      // Another user is unaffected.
      const bob = await start(capped, "tok-bob");
      expect(bob.res.status).toBe(200);

      await call(
        capped,
        "tok-alice",
        `${PLUGIN}/session/${first.data.sessionId}/stop`,
        { method: "POST" },
      );
      expect((await start(capped)).res.status).toBe(200);
    } finally {
      await manager.disposeAll();
      await capped.close();
    }
    expect(await waitFor(() => liveSessions().length === 0)).toBe(true);
  });

  test("a dropped SSH connection ends the session locally", async () => {
    const { data } = await start(core);
    const echo = `${await pagePath(core, "tok-alice", data.sessionId)}echo`;
    expect((await call(core, null, echo)).status).toBe(200);

    ssh.dropAll();
    let gone = false;
    for (let i = 0; i < 100 && !gone; i++) {
      gone = (await call(core, null, echo)).status === 404;
      if (!gone) await new Promise((r) => setTimeout(r, 50));
    }
    expect(gone).toBe(true);
    // The host's watchdog (not Termix) removes the remote server later; clean up here.
    const { RemoteScripts } =
      await import("../../src/backend/remote-scripts.js");
    const { spawnSync } = await import("node:child_process");
    spawnSync("sh", ["-s"], {
      input: RemoteScripts.terminateSession(data.sessionId),
      env: { PATH: process.env.PATH, HOME: home },
    });
  });

  test("the scheduled heartbeat keeps a live session's file fresh, and the reaper spares busy ones", async () => {
    const { data } = await start(core);
    const heartbeat = path.join(sessionsDir(), data.sessionId, "heartbeat");
    const { utimesSync, statSync } = await import("node:fs");
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(heartbeat, old, old);
    await core.runScheduled();
    expect(Date.now() - statSync(heartbeat).mtimeMs).toBeLessThan(60_000);
    const root = await pagePath(core, "tok-alice", data.sessionId);
    expect((await call(core, null, `${root}echo`)).status).toBe(200);
    await call(core, "tok-alice", `${PLUGIN}/session/${data.sessionId}/stop`, {
      method: "POST",
    });
  });

  test("deactivation stops every session and releases every connection", async () => {
    const manager = new VSCodeSessionManager();
    const temp = await startCoreHost({
      ssh,
      users: USERS,
      hostSettings: { "1:vscodePath": STUB },
      activate: (ctx) =>
        void createProxyRouter(
          ctx,
          ctx.http.router({ rawBody: true, public: PUBLIC_ROUTES }),
          manager,
        ),
    });
    try {
      await start(temp);
      await start(temp, "tok-bob");
      expect(manager.size).toBe(2);
      await manager.disposeAll();
      expect(manager.size).toBe(0);
    } finally {
      await temp.close();
    }
    expect(await waitFor(() => liveSessions().length === 0)).toBe(true);
  });
});

describe("choosing what to open", () => {
  const info = async (user: string | null, hostId = 1) => {
    const res = await call(core, user, `${PLUGIN}/workspaces/${hostId}`);
    return {
      res,
      data: (await res.json()) as {
        default: string;
        named: { name: string; path: string }[];
        recent: string[];
      },
    };
  };
  const argsOf = async (sessionId: string, user = "tok-alice") =>
    (await (
      await call(core, null, `${await pagePath(core, user, sessionId)}args`)
    ).json()) as string[];
  const stop = (sessionId: string) =>
    call(core, "tok-alice", `${PLUGIN}/session/${sessionId}/stop`, {
      method: "POST",
    });

  test("lists the host's named workspaces and default, with no history yet", async () => {
    const { res, data } = await info("tok-dave");
    expect(res.status).toBe(200);
    expect(data).toEqual({
      default: "~",
      named: [
        { name: "Proj", path: "~/proj" },
        { name: "Notes", path: "~/notes.txt" },
      ],
      recent: [],
    });
  });

  test("needs a login and a host the user can reach", async () => {
    expect((await info(null)).res.status).toBe(401);
    expect((await info("tok-alice", 2)).res.status).toBe(404);
    expect((await info("tok-alice", 0)).res.status).toBe(400);
    expect(
      (await call(core, "tok-alice", `${PLUGIN}/workspaces/abc`)).status,
    ).toBe(400);
    expect(
      (await call(core, "tok-nouse", `${PLUGIN}/workspaces/1`)).status,
    ).toBe(403);
  });

  test("opens a folder and a .code-workspace file, expanding ~ on the host", async () => {
    const targets: Array<[string, string]> = [
      ["~/proj", path.join(home, "proj")],
      [
        "~/proj/app.code-workspace",
        path.join(home, "proj", "app.code-workspace"),
      ],
      ["/tmp", "/tmp"],
    ];
    for (const [requested, expected] of targets) {
      const { res, data } = await start(core, "tok-alice", {
        hostId: 1,
        workspacePath: requested,
      });
      expect(res.status, requested).toBe(200);
      expect((await argsOf(data.sessionId)).at(-1), requested).toBe(expected);
      await stop(data.sessionId);
    }
  });

  test("a single file is refused with a clear code, and starts nothing", async () => {
    const before = ssh.clients.size;
    const { res, data } = await start(core, "tok-alice", {
      hostId: 1,
      workspacePath: "~/notes.txt",
    });
    expect(res.status).toBe(422);
    expect(data.code).toBe("WORKSPACE_UNSUPPORTED");
    expect((await info("tok-alice")).data.recent).not.toContain("~/notes.txt");
    expect(await waitFor(() => ssh.clients.size <= before)).toBe(true);
  });

  test("remembers what was opened, newest first, per user", async () => {
    const { data: first } = await start(core, "tok-alice", {
      hostId: 1,
      workspacePath: "~/proj",
    });
    const { data: second } = await start(core, "tok-alice", {
      hostId: 1,
      workspacePath: "~/other",
    });
    await stop(first.sessionId);
    await stop(second.sessionId);

    const alice = (await info("tok-alice")).data.recent;
    expect(alice.slice(0, 2)).toEqual(["~/other", "~/proj"]);
    expect((await info("tok-bob")).data.recent).toEqual([]);
  });

  test("with no path it opens the host default and remembers that", async () => {
    const { data } = await start(core, "tok-bob", { hostId: 1 });
    expect((await argsOf(data.sessionId, "tok-bob")).at(-1)).toBe(home);
    await call(core, "tok-bob", `${PLUGIN}/session/${data.sessionId}/stop`, {
      method: "POST",
    });
    expect((await info("tok-bob")).data.recent).toEqual(["~"]);
  });

  test("a path that does not exist is refused, forgotten, and starts nothing", async () => {
    mkdirSync(path.join(home, "gone"));
    const { data } = await start(core, "tok-alice", {
      hostId: 1,
      workspacePath: "~/gone",
    });
    await stop(data.sessionId);
    expect((await info("tok-alice")).data.recent).toContain("~/gone");
    rmSync(path.join(home, "gone"), { recursive: true });

    const before = ssh.clients.size;
    const retry = await start(core, "tok-alice", {
      hostId: 1,
      workspacePath: "~/gone",
    });
    expect(retry.res.status).toBe(422);
    expect(retry.data.code).toBe("WORKSPACE_NOT_FOUND");
    expect((await info("tok-alice")).data.recent).not.toContain("~/gone");
    expect(await waitFor(() => ssh.clients.size <= before)).toBe(true);
    expect(liveSessions()).toEqual([]);
  });

  test("the settings form rejects a bad list and accepts a good one", async () => {
    expect(
      await core.validateHostSettings({ workspaces: "A = ~/a\nB = ~/b" }),
    ).toEqual({});
    expect(await core.validateHostSettings({ workspaces: "" })).toEqual({});
    expect(await core.validateHostSettings({})).toEqual({});
    expect(
      await core.validateHostSettings({ workspaces: "A = ~/a\nA = ~/b" }),
    ).toEqual({
      workspaces: 'Line 2: "A" is listed twice',
    });
  });
});
