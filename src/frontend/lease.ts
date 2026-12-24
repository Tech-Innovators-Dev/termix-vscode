import type { TermixApp } from "@termix-ssh/plugin-sdk/frontend";

const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 5000;

/** Termix closed the login, or the plugin says the session is over. */
const isFinal = (code: number) => code === 1008 || code >= 4000;

/**
 * Holds a session's control socket open while its tab shows it, which is what
 * keeps the page's access alive. Calls `onEnded` once when the session is over.
 */
export function holdLease(
  wsUrl: TermixApp["wsUrl"],
  sessionId: string,
  onEnded: () => void,
): () => void {
  let socket: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = FIRST_RETRY_MS;
  let released = false;

  const retry = () => {
    timer = setTimeout(() => void connect(), delay);
    delay = Math.min(delay * 2, MAX_RETRY_MS);
  };
  const connect = async () => {
    const target = await wsUrl(`/lease?session=${sessionId}`).catch(() => null);
    if (released) return;
    if (!target) return retry();
    const current = new WebSocket(target.url, target.protocols);
    socket = current;
    current.onopen = () => (delay = FIRST_RETRY_MS);
    // A message, unlike a ping frame, also keeps the Termix login from idling out.
    current.onmessage = () => current.send("pong");
    current.onclose = ({ code }) => {
      if (released) return;
      if (!isFinal(code)) return retry();
      released = true;
      onEnded();
    };
  };
  void connect();

  return () => {
    released = true;
    clearTimeout(timer);
    socket?.close();
  };
}
