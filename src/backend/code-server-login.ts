import http from "node:http";
import type { ProxyTarget } from "./proxy.js";

const LOGIN_TIMEOUT_MS = 10_000;

/**
 * Signs in to code-server the way its login page does and returns the cookie
 * to send with every request, whatever this version calls it. The browser
 * never gets it.
 */
export function logIn(target: ProxyTarget, password: string): Promise<string> {
  const body = new URLSearchParams({
    password,
    base: ".",
    href: `http://127.0.0.1:${target.remotePort}/login`,
  }).toString();

  return new Promise((resolve, reject) => {
    const request = http.request({
      agent: target.tunnelAgent,
      method: "POST",
      path: "/login",
      headers: {
        host: `127.0.0.1:${target.remotePort}`,
        "content-type": "application/x-www-form-urlencoded",
        "content-length": Buffer.byteLength(body),
      },
    });
    const timer = setTimeout(
      () => request.destroy(new Error("code-server did not answer the login")),
      LOGIN_TIMEOUT_MS,
    );
    request.on("response", (answer) => {
      clearTimeout(timer);
      const cookies = (answer.headers["set-cookie"] ?? []).map(
        (cookie) => cookie.split(";")[0],
      );
      request.on("error", () => undefined);
      request.destroy();
      if (cookies.length > 0) resolve(cookies.join("; "));
      else reject(new Error("code-server did not accept the plugin's login"));
    });
    request.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    request.end(body);
  });
}
