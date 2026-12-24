/**
 * code-server's page runs in a sandbox with an opaque origin, where reading
 * storage or cookies throws and VS Code does not start. Core also serves
 * sockets only at /plugin-ws/<id>/<exact path>, while code-server opens them
 * relative to its page. This script runs first in the page, gives it storage
 * that lives as long as the page and points its sockets at the plugin's route,
 * with the ticket and the original path in the query.
 *
 * It is served as a file rather than inlined so a Content-Security-Policy that
 * forbids inline scripts cannot block it.
 */
export const PAGE_SHIM_PATH = "/_termix/page-shim.js";
export const WS_ROUTE = "/vscode";

export const PAGE_SHIM_SOURCE = `(function () {
  function define(target, name, descriptor) {
    try {
      descriptor.configurable = true;
      Object.defineProperty(target, name, descriptor);
    } catch (e) {
      console.warn("[termix] could not replace " + name, e);
    }
  }

  function memoryStorage() {
    var data = new Map();
    return {
      get length() { return data.size; },
      key: function (index) { var keys = Array.from(data.keys()); return index in keys ? keys[index] : null; },
      getItem: function (key) { key = String(key); return data.has(key) ? data.get(key) : null; },
      setItem: function (key, value) { data.set(String(key), String(value)); },
      removeItem: function (key) { data.delete(String(key)); },
      clear: function () { data.clear(); }
    };
  }
  ["localStorage", "sessionStorage"].forEach(function (name) {
    var storage = memoryStorage();
    define(window, name, { get: function () { return storage; } });
  });
  define(document, "cookie", { get: function () { return ""; }, set: function () {} });
  define(navigator, "serviceWorker", { value: {
    controller: null,
    ready: new Promise(function () {}),
    register: function () { return Promise.reject(new Error("Service workers are not available in Termix")); },
    getRegistration: function () { return Promise.resolve(undefined); },
    getRegistrations: function () { return Promise.resolve([]); },
    addEventListener: function () {},
    removeEventListener: function () {}
  } });

  // What the sandbox refuses goes to the tab, where the person decides.
  function ask(request) {
    request.termix = "vscode";
    parent.postMessage(request, "*");
  }
  function askOpen(href) { ask({ kind: "open", url: new URL(String(href), location.href).href }); }
  window.open = function (url) {
    // An editor window is a blank page VS Code draws into, which has no stand-in.
    if (url && !/^https?:/.test(new URL(String(url), location.href).href)) return null;
    if (url) askOpen(url);
    var opened = { closed: false, opener: null, focus: function () {}, close: function () {}, location: {} };
    Object.defineProperty(opened.location, "href", { set: askOpen });
    return opened;
  };
  var blobs = new Map();
  var createObjectURL = URL.createObjectURL, revokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = function (blob) {
    var url = createObjectURL.call(URL, blob);
    if (blob instanceof Blob) blobs.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = function (url) { blobs.delete(url); revokeObjectURL.call(URL, url); };
  var click = HTMLElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (!this.hasAttribute("download")) return click.call(this);
    var name = this.download, href = this.href;
    var file = blobs.get(href) || fetch(href).then(function (answer) {
      if (!answer.ok) throw new Error("HTTP " + answer.status);
      return answer.blob();
    });
    Promise.resolve(file).then(function (blob) { ask({ kind: "save", name: name, blob: blob }); }, function (error) {
      console.error("[termix] download failed", error);
    });
  };
  var pastes = new Map(), pasteId = 0;
  if (navigator.clipboard) define(navigator.clipboard, "readText", { value: function () {
    return new Promise(function (resolve, reject) {
      pastes.set(++pasteId, { resolve: resolve, reject: reject });
      ask({ kind: "paste", id: pasteId });
    });
  } });
  addEventListener("message", function (event) {
    if (event.source !== parent || !event.data || event.data.termix !== "vscode") return;
    var paste = pastes.get(event.data.id);
    if (!paste) return;
    pastes.delete(event.data.id);
    if (typeof event.data.text === "string") paste.resolve(event.data.text);
    else paste.reject(new Error("Not allowed"));
  });

  var script = document.currentScript;
  if (!script || !script.src) return;
  var base = new URL(script.src);
  var suffix = ${JSON.stringify(PAGE_SHIM_PATH)};
  if (base.pathname.slice(-suffix.length) !== suffix) return;
  var prefix = base.pathname.slice(0, base.pathname.length - suffix.length + 1);
  var match = /^(.*)\\/plugin-api\\/([^/]+)\\/s\\/([\\w-]{43})\\/$/.exec(prefix);
  if (!match) return;
  var Native = window.WebSocket;

  function rewrite(input) {
    var url;
    try { url = new URL(String(input), location.href); } catch (e) { return input; }
    if (url.host !== location.host || url.pathname.indexOf(prefix) !== 0) return input;
    var target = new URL(match[1] + "/plugin-ws/" + match[2] + ${JSON.stringify(WS_ROUTE)}, location.href);
    target.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    target.searchParams.set("ticket", match[3]);
    target.searchParams.set("path", "/" + url.pathname.slice(prefix.length) + url.search);
    return target.href;
  }

  function TermixWebSocket(url, protocols) {
    return protocols === undefined ? new Native(rewrite(url)) : new Native(rewrite(url), protocols);
  }
  TermixWebSocket.prototype = Native.prototype;
  ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].forEach(function (name) {
    Object.defineProperty(TermixWebSocket, name, { value: Native[name] });
  });
  window.WebSocket = TermixWebSocket;
})();
`;

/** Puts the shim first in the document, ahead of code-server's own scripts. */
export function injectShim(html: string): string {
  const tag = `<script src=".${PAGE_SHIM_PATH}"></script>`;
  const head = /<head[^>]*>/i.exec(html);
  if (head) {
    const at = head.index + head[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }
  return tag + html;
}
