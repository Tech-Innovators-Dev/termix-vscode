import http from "node:http";
import type {
  IncomingHttpHeaders,
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from "node:http";
import type { Duplex } from "node:stream";
import { injectShim } from "./page-shim.js";

/** What a proxied request needs to know about its session. */
export interface ProxyTarget {
  remotePort: number;
  /** Opens SSH channels to the remote loopback port, never a local socket. */
  tunnelAgent: http.Agent;
  /** The plugin's own login to code-server. */
  cookie: string;
}

/** code-server's page is a few kilobytes plus its settings. */
const MAX_HTML_BYTES = 256 * 1024;
const DOCUMENT_TIMEOUT_MS = 15_000;

/**
 * The proxied page is served from Termix's own address, so it must run in an
 * origin of its own even when its URL is opened directly. Never add
 * allow-same-origin.
 */
export const SANDBOX_CSP =
  "sandbox allow-scripts allow-forms allow-downloads allow-modals allow-pointer-lock";

/**
 * Lists of what may pass, never of what may not: a proxy in front of Termix adds
 * identity headers of its own, and a browser obeys some response headers for all
 * of Termix's origin, whatever sandbox the page is in.
 */
const REQUEST_HEADERS = [
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "content-encoding",
  "content-length",
  "content-type",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "if-unmodified-since",
  "range",
  "user-agent",
];
const UPGRADE_HEADERS = [
  "sec-websocket-extensions",
  "sec-websocket-key",
  "sec-websocket-protocol",
  "sec-websocket-version",
  "user-agent",
];
const RESPONSE_HEADERS = [
  "accept-ranges",
  "cache-control",
  "content-disposition",
  "content-encoding",
  "content-language",
  "content-length",
  "content-range",
  "content-security-policy",
  "content-type",
  "etag",
  "expires",
  "last-modified",
  "location",
  "vary",
];
/** The rest of a 101 is written here, so a host cannot set a cookie with it. */
const ACCEPT_HEADERS = [
  ["sec-websocket-accept", "Sec-WebSocket-Accept"],
  ["sec-websocket-extensions", "Sec-WebSocket-Extensions"],
  ["sec-websocket-protocol", "Sec-WebSocket-Protocol"],
];

function pick(
  headers: IncomingHttpHeaders,
  names: readonly string[],
): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const name of names)
    if (headers[name] !== undefined) out[name] = headers[name];
  return out;
}

/** What code-server is told; `Host` is its own, so it sees no trace of Termix. */
export function requestHeaders(
  incoming: IncomingHttpHeaders,
  target: ProxyTarget,
  names: readonly string[] = REQUEST_HEADERS,
): OutgoingHttpHeaders {
  return {
    ...pick(incoming, names),
    host: `127.0.0.1:${target.remotePort}`,
    cookie: target.cookie,
  };
}

/** Keeps a redirect under the ticket, whatever path Termix is served on. */
export function relativeLocation(
  location: string,
  requestPath: string,
  remotePort: number,
): string {
  let path = location;
  const own = new RegExp(
    `^https?://(?:127\\.0\\.0\\.1|localhost):${remotePort}`,
  );
  if (own.test(path)) path = path.replace(own, "") || "/";
  if (!path.startsWith("/") || path.startsWith("//")) return path;
  const depth = (requestPath.match(/\//g) ?? []).length - 1;
  return `./${"../".repeat(depth)}${path.slice(1)}`;
}

export function responseHeaders(
  incoming: IncomingHttpHeaders,
  requestPath: string,
  target: ProxyTarget,
): OutgoingHttpHeaders {
  const out = pick(incoming, RESPONSE_HEADERS);
  if (typeof out.location === "string") {
    out.location = relativeLocation(
      out.location,
      requestPath,
      target.remotePort,
    );
  }
  // A second policy in the list can only narrow the first.
  const own = out["content-security-policy"];
  out["content-security-policy"] = own ? `${own}, ${SANDBOX_CSP}` : SANDBOX_CSP;
  out["referrer-policy"] = "no-referrer";
  return out;
}

/** A plain answer from the ticket route itself, as contained as the page. */
export function sendText(
  res: ServerResponse,
  status: number,
  text: string,
): void {
  if (res.writableEnded) return;
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Security-Policy": SANDBOX_CSP,
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  });
  res.end(text);
}

/** The page itself, as opposed to one of its scripts, images or fetches. */
function isDocumentRequest(req: IncomingMessage, path: string): boolean {
  if (req.method !== "GET" || path !== "/") return false;
  const dest = req.headers["sec-fetch-dest"];
  if (dest) return dest === "document" || dest === "iframe";
  return String(req.headers.accept ?? "").includes("text/html");
}

function relayDocument(
  answer: IncomingMessage,
  res: ServerResponse,
  headers: OutgoingHttpHeaders,
): void {
  const chunks: Buffer[] = [];
  let size = 0;
  const fail = (text: string) => {
    clearTimeout(timer);
    chunks.length = 0;
    answer.destroy();
    sendText(res, 502, text);
  };
  const timer = setTimeout(
    () => fail("The page did not arrive in time."),
    DOCUMENT_TIMEOUT_MS,
  );
  answer.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_HTML_BYTES) fail("The page is too large.");
    else chunks.push(chunk);
  });
  answer.on("close", () => clearTimeout(timer));
  answer.on("end", () => {
    if (res.writableEnded) return;
    const body = Buffer.from(
      injectShim(Buffer.concat(chunks).toString("utf8")),
      "utf8",
    );
    headers["content-length"] = body.length;
    // Its address holds the ticket.
    headers["cache-control"] = "no-store";
    res.writeHead(200, headers);
    res.end(body);
  });
}

/** Streams one request to code-server and the answer back. Returns how to end it early. */
export function forwardHttp(
  req: IncomingMessage,
  res: ServerResponse,
  target: ProxyTarget,
  log: (message: string) => void,
): () => void {
  const url = req.url ?? "/";
  const path = url.split("?")[0];
  const isDocument = isDocumentRequest(req, path);
  const headers = requestHeaders(req.headers, target);
  // The page is rewritten, so it must arrive uncompressed.
  if (isDocument) delete headers["accept-encoding"];

  const upstream = http.request({
    agent: target.tunnelAgent,
    method: req.method,
    path: url,
    headers,
  });
  upstream.on("response", (answer) => {
    const out = responseHeaders(answer.headers, path, target);
    answer.on("error", () => {
      if (!res.writableEnded) res.end();
    });
    const isHtml = /^text\/html/i.test(String(out["content-type"] ?? ""));
    if (isDocument && isHtml && answer.statusCode === 200) {
      relayDocument(answer, res, out);
      return;
    }
    res.writeHead(answer.statusCode ?? 502, out);
    answer.pipe(res);
  });
  upstream.on("error", (error) => {
    log(`vscode proxy error: ${error.message}`);
    sendText(res, 502, "Tunnel offline or connection reset.");
  });
  // The browser went away: stop the transfer on the host too.
  res.once("close", () => upstream.destroy());
  req.pipe(upstream);
  return () => {
    upstream.destroy();
    sendText(res, 404, "Session ended");
  };
}

function refuseUpgrade(socket: Duplex, status: string): void {
  socket.end(
    `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

/** Passes one WebSocket upgrade on, then moves its bytes untouched. */
export function forwardUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  target: ProxyTarget,
  path: string,
  log: (message: string) => void,
): void {
  const upstream = http.request({
    agent: target.tunnelAgent,
    method: "GET",
    path,
    headers: {
      ...requestHeaders(req.headers, target, UPGRADE_HEADERS),
      connection: "Upgrade",
      upgrade: "websocket",
    },
  });
  upstream.on("error", (error) => {
    log(`vscode socket error: ${error.message}`);
    refuseUpgrade(socket, "502 Bad Gateway");
  });
  upstream.on("response", (answer) => {
    answer.resume();
    refuseUpgrade(socket, `${answer.statusCode ?? 502} Refused`);
  });
  upstream.on("upgrade", (answer, remote, remoteHead) => {
    const lines = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
    ];
    for (const [name, label] of ACCEPT_HEADERS)
      if (answer.headers[name]) lines.push(`${label}: ${answer.headers[name]}`);
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (remoteHead.length > 0) socket.write(remoteHead);
    if (head.length > 0) remote.write(head);
    const close = () => {
      remote.destroy();
      socket.destroy();
    };
    for (const end of [remote, socket]) {
      end.on("error", close);
      end.on("close", close);
    }
    remote.pipe(socket);
    socket.pipe(remote);
  });
  socket.once("close", () => upstream.destroy());
  upstream.end();
}
