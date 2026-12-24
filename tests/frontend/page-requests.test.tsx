import { createRef } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("@termix-ssh/plugin-sdk/frontend", () => ({
  useTranslation: () => ({
    t: (key: string, values: Record<string, string> = {}) =>
      `${key} ${values.url ?? ""}${values.name ?? ""}`.trim(),
  }),
}));

import { PageRequestBar } from "../../src/frontend/components/PageRequestBar.js";
import { readPageRequest } from "../../src/frontend/page-requests.js";

const read = (data: unknown) =>
  readPageRequest(
    { termix: "vscode", ...(data as object) },
    "termix.example:8443",
  );

describe("reading a request from a page that may be hostile", () => {
  test("only plain web links to other hosts can be opened", () => {
    expect(read({ kind: "open", url: "https://example.com/a?b#c" })).toEqual({
      kind: "open",
      url: "https://example.com/a?b#c",
    });
    for (const url of [
      "javascript:alert(1)",
      "data:text/html,x",
      "blob:null/x",
      "file:///etc/passwd",
      "termix://host/1",
      "https://user:pass@example.com/",
      `https://example.com/${"a".repeat(3000)}`,
      "not a url",
      "",
      7,
      null,
    ])
      expect(read({ kind: "open", url }), String(url)).toBeNull();
  });

  test("a link to Termix, on any port, is never opened with the person's login", () => {
    for (const url of [
      "https://termix.example:8443/users/me",
      "http://TERMIX.example/plugin-api/x",
      "https://termix.example:9999/",
    ])
      expect(read({ kind: "open", url }), url).toEqual({ kind: "window" });
  });

  test("a file needs real contents, and its name cannot name a folder", () => {
    const blob = new Blob(["x"]);
    expect(read({ kind: "save", name: "../../a/b.txt", blob })).toEqual({
      kind: "save",
      name: "b.txt",
      blob,
    });
    expect(read({ kind: "save", name: "..\\evil.txt", blob })).toMatchObject({
      name: "evil.txt",
    });
    expect(read({ kind: "save", name: "a/", blob })).toMatchObject({
      name: "download",
    });
    expect(
      read({ kind: "save", name: "report\u202Efdp.exe\u0007", blob }),
    ).toMatchObject({ name: "reportfdp.exe" });
    expect(read({ kind: "save", name: "a", blob: "text" })).toBeNull();
    expect(read({ kind: "save", name: 1, blob })).toBeNull();
  });

  test("anything else is dropped", () => {
    expect(read({ kind: "paste", id: "1" })).toBeNull();
    expect(read({ kind: "run", command: "x" })).toBeNull();
    expect(
      readPageRequest({ kind: "open", url: "https://a.example" }, "t"),
    ).toBeNull();
    expect(readPageRequest("open", "t")).toBeNull();
    expect(readPageRequest(null, "t")).toBeNull();
  });
});

describe("asking the person", () => {
  const readText = vi.fn(async () => "clipboard text");
  const page = { postMessage: vi.fn() };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("open", vi.fn());
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { readText },
    });
    readText.mockClear();
    page.postMessage.mockClear();
    const frame = createRef<HTMLIFrameElement>();
    (frame as { current: unknown }).current = { contentWindow: page };
    render(<PageRequestBar frame={frame} />);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const send = (data: object, source: unknown = page) =>
    act(() => {
      const event = new MessageEvent("message", {
        data: { termix: "vscode", ...data },
      });
      Object.defineProperty(event, "source", { value: source });
      window.dispatchEvent(event);
    });
  const arm = () => act(() => vi.advanceTimersByTime(600));
  const button = (name: string) =>
    screen.getByRole("button", { name }) as HTMLButtonElement;

  test("nothing happens until the person clicks, and not under a click already on its way", () => {
    send({ kind: "open", url: "https://example.com/" });
    expect(screen.getByText("ask.open https://example.com/")).toBeTruthy();
    expect(button("ask.openAccept").disabled).toBe(true);
    fireEvent.click(button("ask.openAccept"));
    expect(window.open).not.toHaveBeenCalled();

    arm();
    fireEvent.click(button("ask.openAccept"));
    expect(window.open).toHaveBeenCalledExactlyOnceWith(
      "https://example.com/",
      "_blank",
      "noopener,noreferrer",
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("messages from any other window are ignored", () => {
    send({ kind: "open", url: "https://example.com/" }, window);
    send({ kind: "open", url: "https://example.com/" }, null);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("a later request cannot replace the one being read", () => {
    send({ kind: "open", url: "https://good.example/" });
    arm();
    send({ kind: "open", url: "https://evil.example/" });
    fireEvent.click(button("ask.openAccept"));
    expect(window.open).toHaveBeenCalledWith(
      "https://good.example/",
      "_blank",
      "noopener,noreferrer",
    );
  });

  test("the clipboard is read only on a click, and only the text goes back", async () => {
    send({ kind: "paste", id: 3 });
    arm();
    expect(readText).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(button("ask.pasteAccept")));
    expect(page.postMessage.mock.calls).toEqual([
      [{ termix: "vscode", id: 3, text: "clipboard text" }, "*"],
    ]);
  });

  test("a refused or crowded out paste is answered without the clipboard", () => {
    send({ kind: "paste", id: 1 });
    send({ kind: "paste", id: 2 });
    fireEvent.click(button("ask.dismiss"));
    expect(page.postMessage.mock.calls.map(([message]) => message)).toEqual([
      { termix: "vscode", id: 2, text: null },
      { termix: "vscode", id: 1, text: null },
    ]);
    expect(readText).not.toHaveBeenCalled();
  });

  test("each Dismiss keeps the page quiet for longer, and an accepted request starts over", () => {
    const visible = () => screen.queryByRole("alert") !== null;
    const link = { kind: "open", url: "https://example.com/" };
    send(link);
    for (const quietMs of [2000, 4000, 8000]) {
      fireEvent.click(button("ask.dismiss"));
      act(() => vi.advanceTimersByTime(quietMs - 1));
      send(link);
      expect(visible(), String(quietMs)).toBe(false);
      act(() => vi.advanceTimersByTime(1));
      send(link);
      expect(visible(), String(quietMs)).toBe(true);
    }
    arm();
    fireEvent.click(button("ask.openAccept"));
    send(link);
    expect(visible()).toBe(true);
  });

  test("a new window is explained, with nothing to accept", () => {
    send({ kind: "open", url: `${location.origin}/s/x/?ew=true` });
    expect(screen.getByText("ask.window")).toBeTruthy();
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });
});
