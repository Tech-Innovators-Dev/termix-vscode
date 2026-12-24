import { vi } from "vitest";

/** Stands in for the browser's WebSocket, driven by the test. */
export class FakeSocket {
  static all: FakeSocket[] = [];
  static get last() {
    return FakeSocket.all.at(-1)!;
  }
  onopen?: () => void;
  onmessage?: () => void;
  onclose?: (event: { code: number }) => void;
  send = vi.fn();
  close = vi.fn();
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    FakeSocket.all.push(this);
  }
}

export const wsUrl = vi.fn(async (path: string) => ({
  url: `ws://t${path}`,
  protocols: ["termix.jwt.x"],
}));
