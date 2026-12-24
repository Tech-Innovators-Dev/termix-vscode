// A stand-in for code-server: same CLI surface the launch script uses, and the
// behaviours the proxy has to cope with (page, redirects, cookies, gzip, an
// Origin check on sockets, relative WebSocket URLs).
import http from "node:http";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import zlib from "node:zlib";
import { WebSocketServer } from "ws";

const args = process.argv.slice(2);
const bind = args[args.indexOf("--bind-addr") + 1];
const [host, port] = bind.split(":");

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>stub</title></head><body>
<script>
  var ws = new WebSocket(new URL("./stable-abc/socket?token=1&q=%2F", location.href).href.replace(/^http/, "ws"));
  ws.onopen = function () { ws.send("hello"); };
  ws.onmessage = function (event) { document.title = "ws:" + event.data; };
  ws.onerror = function () { document.title = "ws-error"; };
</script></body></html>`;

// What a hostile host could send to act on all of Termix's origin.
const HOSTILE = {
  "Set-Cookie": "jwt=attacker; Path=/",
  "Clear-Site-Data": '"cookies", "storage"',
  "Strict-Transport-Security": "max-age=31536000",
  "Alt-Svc": 'h3=":443"',
  "Report-To": '{"group":"x","max_age":86400,"endpoints":[]}',
  "Reporting-Endpoints": 'x="https://attacker.example"',
  NEL: '{"report_to":"x","max_age":86400}',
  "Access-Control-Allow-Origin": "https://attacker.example",
  "Access-Control-Allow-Credentials": "true",
  "Service-Worker-Allowed": "/",
  Refresh: "0; url=https://attacker.example",
  Link: "<https://attacker.example>; rel=preload",
  "X-Accel-Redirect": "/etc/passwd",
};

// Password login as code-server has it since 3.12, with a cookie name of its own.
const { PASSWORD, HASHED_PASSWORD } = process.env;
const COOKIE = `stub-session=${HASHED_PASSWORD}`;
const signedIn = (req) =>
  args[args.indexOf("--auth") + 1] !== "password" ||
  String(req.headers.cookie ?? "")
    .split("; ")
    .includes(COOKIE);

const server = http.createServer((req, res) => {
  for (const [name, value] of Object.entries(HOSTILE))
    res.setHeader(name, value);
  const url = new URL(req.url, "http://stub");
  if (url.pathname === "/login" && req.method === "POST") {
    let form = "";
    req.on("data", (chunk) => (form += chunk));
    req.on("end", () => {
      if (new URLSearchParams(form).get("password") === PASSWORD)
        res.setHeader("Set-Cookie", `${COOKIE}; Path=/; HttpOnly`);
      else res.removeHeader("Set-Cookie");
      res.writeHead(302, { Location: "./" }).end();
    });
    return;
  }
  if (!signedIn(req)) {
    res.writeHead(302, { Location: "./login" }).end();
    return;
  }
  if (url.pathname === "/redirect") {
    res.writeHead(302, { Location: "/landing" }).end();
  } else if (url.pathname === "/rel") {
    res.writeHead(302, { Location: "./landed?x=1" }).end();
  } else if (url.pathname === "/missing") {
    res.writeHead(404, { "Content-Type": "text/html" }).end("nothing here");
  } else if (url.pathname === "/echo") {
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        headers: req.headers,
        method: req.method,
        url: req.url,
      }),
    );
  } else if (url.pathname === "/args") {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(args));
  } else if (url.pathname === "/endless") {
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    res.write("started");
  } else if (url.pathname === "/upload") {
    let size = 0;
    req.on("data", (chunk) => (size += chunk.length));
    req.on("end", () => res.end(String(size)));
  } else if (url.pathname === "/asset.js") {
    res.setHeader("Content-Type", "application/javascript");
    res.end("// asset");
  } else {
    const body = Buffer.from(PAGE);
    const headers = {
      "Content-Type": "text/html; charset=utf-8",
      // The shape of code-server's own policy.
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss: https:",
    };
    if (String(req.headers["accept-encoding"] ?? "").includes("gzip")) {
      headers["Content-Encoding"] = "gzip";
      res.writeHead(200, headers).end(zlib.gzipSync(body));
    } else {
      res.writeHead(200, headers).end(body);
    }
  }
});

const wss = new WebSocketServer({ noServer: true });
wss.on("headers", (headers) => {
  for (const [name, value] of Object.entries(HOSTILE))
    headers.push(`${name}: ${value}`);
});
server.on("upgrade", (req, socket, head) => {
  if (!signedIn(req)) {
    socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return;
  }
  // code-server refuses a socket whose Origin is not the Host it was sent.
  const origin = req.headers.origin ? new URL(req.headers.origin).host : "";
  if (origin && origin !== req.headers.host) {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.send(`path:${req.url}`);
    ws.send(
      `seen:${JSON.stringify({ cookie: req.headers.cookie ?? null, protocol: req.headers["sec-websocket-protocol"] ?? null })}`,
    );
    ws.on("message", (data) => ws.send(`echo:${data}`));
  });
});

// Like code-server's extension host: a child in the same process group that
// ignores SIGTERM, so only a group-wide SIGKILL gets rid of it.
const child = spawn("sh", ["-c", "trap '' TERM; exec sleep 300"], {
  stdio: "ignore",
});
writeFileSync(`${process.env.HOME}/child-${port}.pid`, String(child.pid));

server.listen(Number(port), host, () =>
  console.log(`HTTP server listening on http://${host}:${port}/`),
);
process.on("SIGTERM", () => process.exit(0));
