import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { holdLease } from "../../src/frontend/lease.js";
import { FakeSocket, wsUrl } from "./fake-socket.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeSocket);
  FakeSocket.all = [];
  wsUrl.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const settle = () => vi.advanceTimersByTimeAsync(0);

test("opens the control socket with Termix's login and answers its checks", async () => {
  holdLease(wsUrl, "s1", vi.fn());
  await settle();
  expect(FakeSocket.last.url).toBe("ws://t/lease?session=s1");
  expect(FakeSocket.last.protocols).toEqual(["termix.jwt.x"]);
  FakeSocket.last.onmessage!();
  expect(FakeSocket.last.send).toHaveBeenCalledWith("pong");
});

test("a dropped socket is opened again, at most five seconds apart, for as long as it takes", async () => {
  const onEnded = vi.fn();
  holdLease(wsUrl, "s1", onEnded);
  await settle();
  for (const wait of [1000, 2000, 4000, 5000, 5000]) {
    const before = FakeSocket.all.length;
    FakeSocket.last.onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(wait - 1);
    expect(FakeSocket.all).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.all).toHaveLength(before + 1);
  }
  expect(onEnded).not.toHaveBeenCalled();
});

test("no address yet, as while Termix restarts, is tried again too", async () => {
  wsUrl.mockRejectedValueOnce(new Error("503"));
  holdLease(wsUrl, "s1", vi.fn());
  await settle();
  expect(FakeSocket.all).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1000);
  expect(FakeSocket.all).toHaveLength(1);
});

test("the end of the login or the session is final and told once", async () => {
  for (const code of [1008, 4403, 4404]) {
    const onEnded = vi.fn();
    holdLease(wsUrl, "s1", onEnded);
    await settle();
    const opened = FakeSocket.all.length;
    FakeSocket.last.onclose!({ code });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onEnded, String(code)).toHaveBeenCalledOnce();
    expect(FakeSocket.all).toHaveLength(opened);
  }
});

test("releasing closes the socket and stops everything, even before it opened", async () => {
  const onEnded = vi.fn();
  const release = holdLease(wsUrl, "s1", onEnded);
  await settle();
  release();
  expect(FakeSocket.last.close).toHaveBeenCalledOnce();
  FakeSocket.last.onclose!({ code: 1005 });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(onEnded).not.toHaveBeenCalled();
  expect(FakeSocket.all).toHaveLength(1);

  holdLease(wsUrl, "s2", onEnded)();
  await settle();
  expect(FakeSocket.all).toHaveLength(1);
});
