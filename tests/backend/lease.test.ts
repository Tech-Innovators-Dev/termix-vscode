import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import { serveLeases } from "../../src/backend/lease.js";
import { RemoteVSCodeAgent } from "../../src/backend/remote-agent.js";
import {
  CLOSED_GRACE_MS,
  LOST_GRACE_MS,
  OPEN_WITHIN_MS,
  VSCodeSessionManager,
} from "../../src/backend/session-manager.js";

const IDLE_MS = 15 * 60_000;
const SESSION = "0123456789abcdef";
let now: number;
let kill: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  now = 1_000_000;
  vi.spyOn(RemoteVSCodeAgent.prototype, "launchSession").mockResolvedValue({
    sessionId: SESSION,
    port: 1,
    pid: 1,
    cookie: "",
  });
  kill = vi
    .spyOn(RemoteVSCodeAgent.prototype, "killSession")
    .mockResolvedValue();
});
afterEach(() => vi.restoreAllMocks());

async function started(manager = new VSCodeSessionManager({ now: () => now })) {
  const session = await manager.startSession({
    client: { once: vi.fn(), forwardOut: vi.fn() } as never,
    disconnect: vi.fn(),
    hostId: 7,
    ownerId: "alice",
  });
  const opens = () => manager.getSessionByTicket(session.ticket) === session;
  return { manager, session, opens };
}
const lease = () => ({ close: vi.fn() });

describe("a ticket's lifetime", () => {
  test("a session no tab takes is refused and stopped after a minute", async () => {
    const { manager, opens } = await started();
    now += OPEN_WITHIN_MS - 1;
    await manager.sweep();
    expect(opens()).toBe(true);
    now += 1;
    expect(opens()).toBe(false);
    await manager.sweep();
    expect(manager.size).toBe(0);
    expect(kill).toHaveBeenCalledOnce();
  });

  test("it lasts while a tab holds it", async () => {
    const { manager, session, opens } = await started();
    manager.attachLease(session, lease());
    now += 12 * 3_600_000;
    await manager.sweep();
    expect(opens()).toBe(true);
  });

  test("a login that ends (1008) revokes it, its sockets and other tabs at once", async () => {
    const { manager, session, opens } = await started();
    const [first, second] = [lease(), lease()];
    manager.attachLease(session, first);
    manager.attachLease(session, second);
    const end = vi.fn();
    manager.track(session, end);

    manager.detachLease(session, first, 1008);
    expect(opens()).toBe(false);
    expect(end).toHaveBeenCalled();
    expect(second.close).toHaveBeenCalledWith(4404, "Session ended");
    expect(manager.size).toBe(0);
  });

  test("a closed tab ends the session after a short grace", async () => {
    for (const code of [1000, 1001, 1005]) {
      const { manager, session, opens } = await started();
      const held = lease();
      manager.attachLease(session, held);
      manager.detachLease(session, held, code);
      now += CLOSED_GRACE_MS - 1;
      await manager.sweep();
      expect(opens(), String(code)).toBe(true);
      now += 1;
      await manager.sweep();
      expect(manager.size, String(code)).toBe(0);
    }
  });

  test("a lost network suspends the ticket, and the returning tab gets the same session back", async () => {
    const { manager, session, opens } = await started();
    const held = lease();
    manager.attachLease(session, held);
    const end = vi.fn();
    manager.track(session, end);
    manager.detachLease(session, held, 1006);

    now += LOST_GRACE_MS - 1;
    await manager.sweep();
    expect(opens()).toBe(true);
    expect(end).not.toHaveBeenCalled();
    now += 1;
    await manager.sweep();
    expect(opens()).toBe(false);
    expect(end).toHaveBeenCalled();
    expect(manager.size).toBe(1);

    now += 10 * 60_000;
    manager.attachLease(session, lease());
    expect(opens()).toBe(true);
    expect(kill).not.toHaveBeenCalled();
  });

  test("a tab that never returns leaves the session to the idle limit", async () => {
    const { manager, session } = await started();
    const held = lease();
    manager.attachLease(session, held);
    manager.detachLease(session, held, 1006);
    now += IDLE_MS;
    expect(await manager.reapIdle(IDLE_MS)).toEqual([SESSION]);
  });

  test("one of two holders leaving changes nothing", async () => {
    const { manager, session, opens } = await started();
    const [first, second] = [lease(), lease()];
    manager.attachLease(session, first);
    manager.attachLease(session, second);
    manager.detachLease(session, first, 1001);
    now += 3_600_000;
    await manager.sweep();
    expect(opens()).toBe(true);
  });

  test("the remote stop runs outside the socket that caused it", async () => {
    const context = new AsyncLocalStorage<string>();
    const { manager, session } = await started();
    const held = lease();
    manager.attachLease(session, held);
    let seen: string | undefined = "not called";
    kill.mockImplementation(async () => void (seen = context.getStore()));
    context.run("a closed socket's rights", () =>
      manager.detachLease(session, held, 1008),
    );
    expect(seen).toBeUndefined();
  });
});

describe("the control socket", () => {
  const CHECK_MS = 15_000;

  function connect(
    manager: VSCodeSessionManager,
    user = "alice",
    initial: { use?: boolean; fail?: boolean } = {},
    apiKeyId?: string,
  ) {
    const rights = { use: true, host: true, fail: false, ...initial };
    let handler!: (connection: unknown) => void;
    serveLeases(
      {
        log: { warn: vi.fn() },
        rbac: {
          has: async () => {
            if (rights.fail) throw new Error("database is busy");
            return rights.use;
          },
        },
        hosts: { checkAccess: async () => ({ hasAccess: rights.host }) },
        ws: { route: (_path: string, fn: typeof handler) => (handler = fn) },
      } as never,
      manager,
    );
    const socket = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn(),
    });
    handler({
      userId: user,
      apiKeyId,
      socket,
      request: { url: `/plugin-ws/termix-vscode/lease?session=${SESSION}` },
    });
    return { socket, rights };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
  });

  test("someone else's session looks like one that is over", async () => {
    const { manager } = await started();
    const { socket } = connect(manager, "bob");
    expect(socket.close).toHaveBeenCalledWith(4404, "Session ended");
  });

  test("an API key cannot hold its user's session, nor end it", async () => {
    const { manager, session } = await started();
    const { socket } = connect(manager, "alice", {}, "key-1");
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    expect(socket.close).toHaveBeenCalledWith(4403, "Not for API keys");
    expect(session.leases.size).toBe(0);
    expect(session.refuseAt).toBe(now + OPEN_WITHIN_MS);
    expect(manager.size).toBe(1);
  });

  for (const right of ["use", "host"] as const) {
    test(`losing the ${right} right ends the session at the next check`, async () => {
      const { manager, opens } = await started();
      const { socket, rights } = connect(manager);
      await vi.advanceTimersByTimeAsync(0);
      expect(socket.send).toHaveBeenCalledWith("ping");
      socket.emit("message");

      rights[right] = false;
      await vi.advanceTimersByTimeAsync(CHECK_MS);
      expect(socket.close).toHaveBeenCalledWith(4403, "Session ended");
      expect(opens()).toBe(false);
      expect(manager.size).toBe(0);
    });
  }

  test("a tab that stops answering counts as lost, not as closed", async () => {
    const { manager, session } = await started();
    const { socket } = connect(manager);
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    expect(session.leases.size).toBe(1);
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    expect(socket.terminate).toHaveBeenCalledOnce();
    expect(session.leases.size).toBe(0);
    expect(session.refuseAt).toBe(now + LOST_GRACE_MS);
    expect(manager.size).toBe(1);
  });

  test("a failing check gives no access, however often the tab comes back", async () => {
    const { manager, session, opens } = await started();
    const first = connect(manager);
    await vi.advanceTimersByTimeAsync(0);
    expect(session.leases.size).toBe(1);

    first.rights.fail = true;
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    expect(first.socket.terminate).toHaveBeenCalledOnce();
    const refuseAt = now + LOST_GRACE_MS;
    expect(session.refuseAt).toBe(refuseAt);

    for (let attempt = 0; attempt < 5; attempt++) {
      now += 5000;
      const { socket } = connect(manager, "alice", { fail: true });
      socket.emit("message");
      await vi.advanceTimersByTimeAsync(0);
      expect(socket.terminate).toHaveBeenCalledOnce();
      expect(session.refuseAt).toBe(refuseAt);
    }
    expect(opens()).toBe(false);

    connect(manager);
    await vi.advanceTimersByTimeAsync(0);
    expect(opens()).toBe(true);
  });

  test("messages the tab sends on its own do not skip a check", async () => {
    const { manager } = await started();
    const { socket, rights } = connect(manager);
    await vi.advanceTimersByTimeAsync(0);
    rights.use = false;
    for (let i = 0; i < 15; i++) {
      socket.emit("message");
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(manager.size).toBe(0);
  });

  test("without rights from the start the tab never holds the session", async () => {
    const { manager } = await started();
    const attach = vi.spyOn(manager, "attachLease");
    const { socket } = connect(manager, "alice", { use: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(attach).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledWith(4403, "Session ended");
    expect(manager.size).toBe(0);
  });

  test("a session stopped during the first check is reported as over", async () => {
    const { manager } = await started();
    const { socket } = connect(manager);
    void manager.stopSession(SESSION);
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.close).toHaveBeenCalledWith(4404, "Session ended");
  });

  test("a logout during the first check ends the session too", async () => {
    const { manager } = await started();
    const { socket } = connect(manager);
    socket.emit("close", 1008);
    expect(manager.size).toBe(0);
  });

  test("a closed socket is not checked again", async () => {
    const { manager } = await started();
    const { socket } = connect(manager);
    await vi.advanceTimersByTimeAsync(0);
    socket.emit("close", 1001);
    await vi.advanceTimersByTimeAsync(10 * CHECK_MS);
    expect(socket.send).toHaveBeenCalledOnce();
  });
});
