import { randomBytes } from "node:crypto";
import type { Client, ClientChannel } from "ssh2";
import { logIn } from "./code-server-login.js";
import { RemoteScripts } from "./remote-scripts.js";
import { createTunnelAgent } from "./tunnel-bridge.js";

export interface HostProbeResult {
  os: string;
  arch: string;
  binaryPath: string | null;
  isSupported: boolean;
}

export interface RemoteLaunchResult {
  sessionId: string;
  port: number;
  pid: number;
  /** The plugin's login to the code-server it started. */
  cookie: string;
}

interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const READINESS_TIMEOUT_MS = 45_000;
/** The port is only picked before code-server binds it, so another program can take it first. */
const LAUNCH_ATTEMPTS = 3;
/** Every script prints a few lines; a hostile host could print without end. */
const MAX_OUTPUT_BYTES = 64 * 1024;

export class RemoteVSCodeAgent {
  constructor(private readonly client: Client) {}

  /** Feeds the script to `sh -s` so the remote login shell never parses it. */
  private runScript(
    script: string,
    timeoutMs = DEFAULT_EXEC_TIMEOUT_MS,
  ): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      this.client.exec(
        "sh -s",
        (err: Error | undefined, channel: ClientChannel) => {
          if (err) return reject(err);

          let stdout = "";
          let stderr = "";
          let size = 0;
          const abort = (reason: string) => {
            clearTimeout(timer);
            channel.close();
            channel.destroy();
            channel.stderr.destroy();
            reject(new Error(`Remote command ${reason}`));
          };
          const timer = setTimeout(
            () => abort(`timed out after ${timeoutMs}ms`),
            timeoutMs,
          );
          const fits = (chunk: Buffer) => {
            const before = size;
            size += chunk.length;
            if (size <= MAX_OUTPUT_BYTES) return true;
            if (before <= MAX_OUTPUT_BYTES) abort("printed too much");
            return false;
          };

          channel.on("data", (chunk: Buffer) => {
            if (fits(chunk)) stdout += chunk.toString("utf8");
          });
          channel.stderr.on("data", (chunk: Buffer) => {
            if (fits(chunk)) stderr += chunk.toString("utf8");
          });
          channel.on("error", () => undefined);
          channel.stderr.on("error", () => undefined);
          channel.on("close", (code: number | null) => {
            clearTimeout(timer);
            resolve({ stdout: stdout.trim(), stderr: stderr.trim(), code });
          });

          channel.end(script);
        },
      );
    });
  }

  async probeHost(customPath?: string): Promise<HostProbeResult> {
    const { stdout, code } = await this.runScript(
      RemoteScripts.probeEnvironment(customPath),
    );

    if (code !== 0 && !stdout) {
      throw new Error(`Probe failed with exit code ${code}`);
    }

    let os = "";
    let arch = "";
    let binaryPath: string | null = null;

    for (const line of stdout.split("\n")) {
      if (line.startsWith("OS:")) os = line.slice("OS:".length).trim();
      if (line.startsWith("ARCH:")) arch = line.slice("ARCH:".length).trim();
      if (line.startsWith("FOUND:"))
        binaryPath = line.slice("FOUND:".length).trim();
    }

    return { os, arch, binaryPath, isSupported: binaryPath !== null };
  }

  async launchSession(options: {
    workspacePath: string;
    customBinaryPath?: string;
  }): Promise<RemoteLaunchResult> {
    const probe = await this.probeHost(options.customBinaryPath);
    if (!probe.isSupported || !probe.binaryPath) {
      throw new Error("ERR_CODE_SERVER_NOT_INSTALLED");
    }
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.launchOnce(probe.binaryPath, options.workspacePath);
      } catch (err) {
        const portTaken = (err as Error).message.includes("EADDRINUSE");
        if (!portTaken || attempt === LAUNCH_ATTEMPTS) throw err;
      }
    }
  }

  private async launchOnce(
    binaryPath: string,
    workspacePath: string,
  ): Promise<RemoteLaunchResult> {
    const sessionId = randomBytes(8).toString("hex");
    const password = randomBytes(32).toString("hex");
    const { stdout, code, stderr } = await this.runScript(
      RemoteScripts.launchCodeServer({
        binaryPath,
        sessionId,
        workspacePath,
        password,
      }),
    );
    if (stdout.includes("UNSUPPORTED_FILE")) {
      throw new Error("ERR_WORKSPACE_UNSUPPORTED");
    }
    if (stdout.includes("NO_WORKSPACE")) {
      throw new Error("ERR_WORKSPACE_NOT_FOUND");
    }
    if (code !== 0) {
      throw new Error(`Launch script failed: ${stderr || stdout}`);
    }

    const match = stdout.match(/SPAWNED:(\d+):(\d+)/);
    if (!match) {
      throw new Error(`Malformed spawn output: ${stdout}`);
    }

    const port = Number.parseInt(match[1], 10);
    const pid = Number.parseInt(match[2], 10);

    try {
      const readiness = await this.runScript(
        RemoteScripts.checkReadiness(sessionId, port),
        READINESS_TIMEOUT_MS,
      );
      if (!readiness.stdout.startsWith("READY")) {
        const detail = readiness.stdout.split("\n").slice(1).join("\n");
        throw new Error(
          `VS Code server failed to start on 127.0.0.1:${port}${detail ? `:\n${detail}` : ""}`,
        );
      }
      const tunnelAgent = createTunnelAgent(this.client, port);
      const cookie = await logIn(
        { remotePort: port, tunnelAgent, cookie: "" },
        password,
      );
      return { sessionId, port, pid, cookie };
    } catch (err) {
      await this.killSession(sessionId).catch(() => undefined);
      throw err;
    }
  }

  /** True while the session's code-server still runs on the host. */
  async heartbeat(sessionId: string): Promise<boolean> {
    const { stdout } = await this.runScript(
      RemoteScripts.heartbeat(sessionId),
      10_000,
    );
    return stdout.includes("BEAT");
  }

  async killSession(
    sessionId: string,
    options: { background?: boolean } = {},
  ): Promise<void> {
    await this.runScript(RemoteScripts.terminateSession(sessionId, options));
  }
}
