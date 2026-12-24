import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type http from "node:http";
import type { Client } from "ssh2";
import { RemoteVSCodeAgent } from "./remote-agent.js";
import { createTunnelAgent } from "./tunnel-bridge.js";

export const ERR_TOO_MANY_SESSIONS = "ERR_TOO_MANY_SESSIONS";

/** Close codes the tab's control socket gets when its session is over. */
export const SESSION_ENDED = 4404;
export const ACCESS_ENDED = 4403;

/** Core closes a socket with this when the login that opened it ends. */
const LOGIN_ENDED = 1008;
/** What a browser sends when a tab, a frame or the page goes away in order. */
const TAB_CLOSED = new Set([1000, 1001, 1005]);

/** How long a started session waits for its tab to take it. */
export const OPEN_WITHIN_MS = 60_000;
/** A closed tab's session ends after this, unless the tab comes straight back. */
export const CLOSED_GRACE_MS = 5_000;
/** How long the page keeps its access after the control socket was lost. */
export const LOST_GRACE_MS = 10_000;

/** Requests and sockets one session may have open; VS Code itself needs about ten. */
export const MAX_TRANSFERS = 64;

/** The tab's hold on a session. */
export interface Lease {
  close: (code: number, reason: string) => void;
}

export interface ActiveSession {
  sessionId: string;
  /**
   * Opens this session's page and sockets. Apart from the session id, which
   * names a folder on the host that others there may see.
   */
  ticket: string;
  hostId: number;
  ownerId: string;
  remotePort: number;
  /** Opens one SSH channel per connection, straight to the remote daemon. */
  tunnelAgent: http.Agent;
  cookie: string;
  agent: RemoteVSCodeAgent;
  /** Ends the SSH connection the session runs over. */
  disconnect: () => void;
  /** Ends each request and socket now being proxied for this session. */
  transfers: Set<() => void>;
  leases: Set<Lease>;
  /** From this time the ticket opens nothing. */
  refuseAt: number;
  /** From this time the session is stopped. */
  stopAt: number;
  lastActivity: number;
}

export interface SessionManagerOptions {
  maxSessionsPerUser?: number;
  now?: () => number;
}

export class VSCodeSessionManager {
  private sessions = new Map<string, ActiveSession>();
  private pendingByOwner = new Map<string, number>();
  private readonly maxSessionsPerUser: number;
  private readonly now: () => number;
  /** Runs work outside a request or socket, whose rights to call core end with it. */
  private readonly detached = AsyncLocalStorage.snapshot();

  constructor(options: SessionManagerOptions = {}) {
    this.maxSessionsPerUser = options.maxSessionsPerUser ?? 5;
    this.now = options.now ?? Date.now;
  }

  private countFor(ownerId: string): number {
    let count = this.pendingByOwner.get(ownerId) ?? 0;
    for (const session of this.sessions.values())
      if (session.ownerId === ownerId) count++;
    return count;
  }

  /** The caller keeps `disconnect` ownership only until this resolves or throws. */
  async startSession(options: {
    client: Client;
    disconnect: () => void;
    hostId: number;
    ownerId: string;
    workspacePath?: string;
    customBinaryPath?: string;
  }): Promise<ActiveSession> {
    if (this.countFor(options.ownerId) >= this.maxSessionsPerUser) {
      options.disconnect();
      throw new Error(ERR_TOO_MANY_SESSIONS);
    }
    this.pendingByOwner.set(
      options.ownerId,
      (this.pendingByOwner.get(options.ownerId) ?? 0) + 1,
    );

    const agent = new RemoteVSCodeAgent(options.client);
    try {
      let launchResult;
      try {
        launchResult = await agent.launchSession({
          workspacePath: options.workspacePath ?? "~",
          customBinaryPath: options.customBinaryPath,
        });
      } catch (err) {
        options.disconnect();
        throw err;
      }

      const openUntil = this.now() + OPEN_WITHIN_MS;
      const session: ActiveSession = {
        sessionId: launchResult.sessionId,
        ticket: randomBytes(32).toString("base64url"),
        hostId: options.hostId,
        ownerId: options.ownerId,
        remotePort: launchResult.port,
        tunnelAgent: createTunnelAgent(options.client, launchResult.port),
        cookie: launchResult.cookie,
        agent,
        disconnect: options.disconnect,
        transfers: new Set(),
        leases: new Set(),
        refuseAt: openUntil,
        stopAt: openUntil,
        lastActivity: this.now(),
      };
      this.sessions.set(session.sessionId, session);

      // A dropped connection ends the session; the host's watchdog stops the
      // remote server once the heartbeat goes quiet.
      options.client.once("close", () => {
        if (!this.release(session)) return;
        try {
          session.disconnect();
        } catch {
          // Already closed.
        }
      });
      return session;
    } finally {
      const left = (this.pendingByOwner.get(options.ownerId) ?? 1) - 1;
      if (left > 0) this.pendingByOwner.set(options.ownerId, left);
      else this.pendingByOwner.delete(options.ownerId);
    }
  }

  /** Forgets a session and drops everything local to it. Idempotent. */
  private release(session: ActiveSession, code = SESSION_ENDED): boolean {
    if (this.sessions.get(session.sessionId) !== session) return false;
    this.sessions.delete(session.sessionId);
    session.tunnelAgent.destroy();
    this.dropTransfers(session);
    for (const lease of session.leases) lease.close(code, "Session ended");
    session.leases.clear();
    return true;
  }

  private dropTransfers(session: ActiveSession): void {
    for (const end of session.transfers) end();
    session.transfers.clear();
  }

  /** Stops a session, or does nothing for an unknown id. */
  async stopSession(
    sessionId: string,
    code = SESSION_ENDED,
    options: { background?: boolean } = {},
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || !this.release(session, code)) return;

    await this.detached(async () => {
      try {
        await session.agent.killSession(sessionId, options);
      } catch {
        // The remote host or SSH connection may already be gone.
      } finally {
        session.disconnect();
      }
    });
  }

  /** The session, only when `ownerId` started it. */
  getSessionFor(
    sessionId: string,
    ownerId: string | undefined,
  ): ActiveSession | undefined {
    const session = this.sessions.get(sessionId);
    if (!session || !ownerId || session.ownerId !== ownerId) return undefined;
    return session;
  }

  /** The session a ticket opens, while its tab holds it. */
  getSessionByTicket(ticket: string | null): ActiveSession | undefined {
    if (!ticket) return undefined;
    for (const session of this.sessions.values())
      if (session.ticket === ticket)
        return this.now() < session.refuseAt ? session : undefined;
    return undefined;
  }

  /** False when the session is already over. */
  attachLease(session: ActiveSession, lease: Lease): boolean {
    if (this.sessions.get(session.sessionId) !== session) return false;
    session.leases.add(lease);
    session.refuseAt = Infinity;
    session.stopAt = Infinity;
    return true;
  }

  /** `code` is the socket's close code, which tells a logout, a closed tab and a lost network apart. */
  detachLease(session: ActiveSession, lease: Lease, code: number): void {
    const held = session.leases.delete(lease);
    if (code === LOGIN_ENDED) {
      void this.stopSession(session.sessionId);
      return;
    }
    if (!held) return;
    if (session.leases.size > 0) return;
    if (TAB_CLOSED.has(code)) {
      session.refuseAt = session.stopAt = this.now() + CLOSED_GRACE_MS;
      return;
    }
    // The server stays for the idle limit, so a laptop that slept gets its terminals back.
    session.refuseAt = this.now() + LOST_GRACE_MS;
  }

  /** Applies the deadlines `detachLease` set. */
  async sweep(): Promise<void> {
    const now = this.now();
    await Promise.all(
      [...this.sessions.values()].map(async (session) => {
        if (now >= session.stopAt) await this.stopSession(session.sessionId);
        else if (now >= session.refuseAt) this.dropTransfers(session);
      }),
    );
  }

  touch(session: ActiveSession): void {
    session.lastActivity = this.now();
  }

  /**
   * Counts a request or socket as open until the returned function is called, so
   * stop can end it and idleness can see it. Null when the session has too many.
   */
  track(session: ActiveSession, end: () => void): (() => void) | null {
    if (session.transfers.size >= MAX_TRANSFERS) return null;
    session.transfers.add(end);
    this.touch(session);
    return () => {
      session.transfers.delete(end);
      this.touch(session);
    };
  }

  /** Stops sessions with no open socket and no request for `idleMs`. */
  async reapIdle(idleMs: number): Promise<string[]> {
    const cutoff = this.now() - idleMs;
    const idle = [...this.sessions.values()].filter(
      (session) =>
        session.transfers.size === 0 && session.lastActivity <= cutoff,
    );
    await Promise.all(
      idle.map((session) => this.stopSession(session.sessionId)),
    );
    return idle.map((session) => session.sessionId);
  }

  /** Tells each host its session is still wanted. A host that lost it ends the session. */
  async heartbeatAll(): Promise<void> {
    await Promise.all(
      [...this.sessions.values()].map(async (session) => {
        try {
          if (!(await session.agent.heartbeat(session.sessionId))) {
            await this.stopSession(session.sessionId);
          }
        } catch {
          // A dead SSH connection closes the session through its close event.
        }
      }),
    );
  }

  get size(): number {
    return this.sessions.size;
  }

  /** Core allows a plugin 1.5 seconds to stop, so the hosts finish on their own. */
  async disposeAll(): Promise<void> {
    await Promise.all(
      Array.from(this.sessions.keys()).map((id) =>
        this.stopSession(id, SESSION_ENDED, { background: true }),
      ),
    );
  }
}
