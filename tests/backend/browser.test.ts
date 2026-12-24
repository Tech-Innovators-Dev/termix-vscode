import { existsSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { activate } from "../../src/backend/index.js";
import { startCoreHost, type CoreHost } from "./support/core-host.js";
import { FakeSshServer } from "./support/fake-ssh.js";

const CHROME =
  process.env.CHROME_PATH ??
  [
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].find(existsSync);
const STUB = path.resolve(import.meta.dirname, "support/stub-code-server");
const PLUGIN = "/plugin-api/termix-vscode";

// Not skipped without a browser: these are the only tests of the sandbox itself.
if (!CHROME) throw new Error("No Chrome or Chromium found, set CHROME_PATH");

describe("in a real browser", () => {
  let browser: Browser;
  let ssh: FakeSshServer;
  let core: CoreHost;
  let sessionId: string;

  beforeAll(async () => {
    ssh = new FakeSshServer(mkdtempSync(path.join(tmpdir(), "vsc-br-")));
    await ssh.listen();
    core = await startCoreHost({
      ssh,
      users: { tok: "alice" },
      hostSettings: { "1:vscodePath": STUB },
      activate,
    });
    const res = await fetch(`${core.baseUrl}${PLUGIN}/session/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: "jwt=tok" },
      body: JSON.stringify({ hostId: 1 }),
    });
    sessionId = ((await res.json()) as { sessionId: string }).sessionId;
    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: true,
      args: ["--no-sandbox", "--disable-gpu"],
    });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await core?.disposeAll();
    await core?.close();
    await ssh?.close();
  });

  /** The tab's request bar over the page's frame, with the browser's own parts recorded. */
  async function tabScript() {
    // esbuild comes with the SDK, which builds the plugin with it.
    const sdk = createRequire(
      path.resolve(
        import.meta.dirname,
        "../../node_modules/@termix-ssh/plugin-sdk/package.json",
      ),
    );
    const { outputFiles } = await (
      sdk("esbuild") as typeof import("esbuild")
    ).build({
      stdin: {
        contents: `
          import { createRoot } from "react-dom/client";
          import { PageRequestBar } from "../../src/frontend/components/PageRequestBar.tsx";
          Object.defineProperty(navigator, "clipboard", { value: { readText: async () => "the clipboard" } });
          window.open = (url) => void (window.opened = url);
          const frame = { current: document.querySelector("iframe") };
          createRoot(document.getElementById("bar")).render(<PageRequestBar frame={frame} />);`,
        resolveDir: import.meta.dirname,
        loader: "tsx",
      },
      bundle: true,
      write: false,
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      plugins: [
        {
          name: "sdk",
          setup: (build) => {
            build.onResolve({ filter: /plugin-sdk\/frontend$/ }, () => ({
              path: "sdk",
              namespace: "sdk",
            }));
            build.onLoad({ filter: /.*/, namespace: "sdk" }, () => ({
              contents:
                "export const useTranslation = () => ({ t: (key) => key });",
            }));
          },
        },
      ],
    });
    return outputFiles[0].text;
  }

  /** The tab's nesting: a sandboxed frame whose first request logs in with the frame token. */
  async function openPage(block?: RegExp, script?: string) {
    const page = await browser.newPage();
    await page.setCookie({ name: "jwt", value: "tok", url: core.baseUrl });
    if (block) {
      await page.setRequestInterception(true);
      page.on("request", (request) =>
        block.test(request.url()) ? request.abort() : request.continue(),
      );
    }
    await page.goto(`${core.baseUrl}/`);
    await page.evaluate((src: string) => {
      document.body.innerHTML = `<div id="bar"></div><iframe sandbox="allow-scripts" src="${src}" style="width:600px;height:400px"></iframe>`;
    }, `${PLUGIN}/session/${sessionId}/open?_frameToken=tok`);
    if (script) await page.addScriptTag({ content: script });
    const frame = await page.waitForFrame((candidate) =>
      candidate.url().includes("/s/"),
    );
    return { page, frame };
  }

  test("code-server's page talks through the rewritten socket and learns nothing of Termix", async () => {
    const { page, frame } = await openPage();
    await frame.waitForFunction(() => document.title === "ws:echo:hello", {
      timeout: 15_000,
    });
    const seen = await frame.evaluate(() => ({
      origin: window.origin,
      cookie: document.cookie,
      addresses: JSON.stringify([
        location.href,
        document.referrer,
        performance.getEntries().map((entry) => entry.name),
      ]),
      stored: (localStorage.setItem("a", "1"), localStorage.getItem("a")),
    }));
    expect(seen.origin).toBe("null");
    expect(seen.cookie).toBe("");
    expect(seen.addresses).toContain("/s/");
    expect(seen.addresses).not.toMatch(/_frameToken|session\//);
    expect(seen.stored).toBe("1");
    await page.close();
  }, 30_000);

  test("what the sandbox refuses is asked of the tab instead", async () => {
    const { page, frame } = await openPage();
    await frame.waitForFunction(() => document.title === "ws:echo:hello");
    await page.evaluate(() => {
      const seen: unknown[] = [];
      Object.assign(window, { seen });
      addEventListener("message", async (event) => {
        const { blob, ...rest } = event.data;
        seen.push({ ...rest, text: blob && (await blob.text()) });
        if (rest.kind === "paste")
          (event.source as Window).postMessage(
            { termix: "vscode", id: rest.id, text: "from the tab" },
            "*",
          );
      });
    });
    const pasted = await frame.evaluate(async () => {
      const opened = window.open()!;
      opened.location.href = "https://example.com/docs";
      const link = document.createElement("a");
      link.download = "notes.txt";
      link.href = URL.createObjectURL(new Blob(["file contents"]));
      link.click();
      return navigator.clipboard.readText();
    });
    expect(pasted).toBe("from the tab");
    const seen = await page.evaluate(
      () => (window as unknown as { seen: object[] }).seen,
    );
    expect(seen).toEqual([
      { termix: "vscode", kind: "open", url: "https://example.com/docs" },
      { termix: "vscode", kind: "paste", id: 1 },
      {
        termix: "vscode",
        kind: "save",
        name: "notes.txt",
        text: "file contents",
      },
    ]);
    await page.close();
  }, 30_000);

  test("a hostile host's headers change nothing for the rest of Termix", async () => {
    const { page, frame } = await openPage();
    await frame.waitForFunction(() => document.title === "ws:echo:hello");
    const cookies = await page.cookies(core.baseUrl);
    expect(cookies.map(({ name, value }) => [name, value])).toEqual([
      ["jwt", "tok"],
    ]);
    await page.close();
  }, 30_000);

  test("the tab asks for a click, then opens the link and pastes", async () => {
    const { page, frame } = await openPage(undefined, await tabScript());
    await frame.waitForFunction(() => document.title === "ws:echo:hello");
    await page.waitForFunction(() => !!document.querySelector("#bar"));

    const pasted = frame.evaluate(() => navigator.clipboard.readText());
    const accept = async (label: string) => {
      const button = await page.waitForSelector(`::-p-text(${label})`);
      await page.waitForFunction(
        (element) => !(element as HTMLButtonElement).disabled,
        {},
        button,
      );
      await button!.click();
    };
    await accept("ask.pasteAccept");
    expect(await pasted).toBe("the clipboard");

    await frame.evaluate(() => {
      window.open()!.location.href = "https://example.com/docs";
    });
    await accept("ask.openAccept");
    expect(
      await page.evaluate(
        () => (window as unknown as { opened: string }).opened,
      ),
    ).toBe("https://example.com/docs");
    await page.close();
  }, 30_000);

  test("without the shim the same page cannot connect or store (the shim is what makes it work)", async () => {
    const { page, frame } = await openPage(/page-shim\.js$/);
    await frame.waitForFunction(() => document.title === "ws-error", {
      timeout: 15_000,
    });
    const storage = await frame.evaluate(() => {
      try {
        return String(localStorage.length);
      } catch (error) {
        return (error as Error).name;
      }
    });
    expect(storage).toBe("SecurityError");
    await page.close();
  }, 30_000);

  test("opened in a tab of its own, the page still has no part in Termix's origin", async () => {
    const page = await browser.newPage();
    await page.setCookie({ name: "jwt", value: "tok", url: core.baseUrl });
    await page.goto(`${core.baseUrl}${PLUGIN}/session/${sessionId}/open`);
    expect(page.url()).toContain("/s/");
    expect(await page.evaluate(() => window.origin)).toBe("null");
    await page.close();
  }, 30_000);
});
