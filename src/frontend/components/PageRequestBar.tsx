import { useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "@termix-ssh/plugin-sdk/frontend";
import { readPageRequest, type PageRequest } from "../page-requests.js";

/** A button that appears under the pointer must not take a click meant for the page. */
const ARM_AFTER_MS = 600;
/** Each Dismiss in a row doubles how long the page stays unheard. */
const FIRST_QUIET_MS = 2000;
const MAX_QUIET_MS = 60_000;

const BUTTON =
  "border border-border px-2 py-0.5 text-foreground disabled:opacity-50";

function saveBlob(name: string, blob: Blob) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

/** Asks before doing what the sandboxed page cannot do itself, one request at a time. */
export function PageRequestBar({
  frame,
}: {
  frame: RefObject<HTMLIFrameElement | null>;
}) {
  const { t } = useTranslation();
  const [request, setRequest] = useState<PageRequest | null>(null);
  const [armed, setArmed] = useState(false);
  const shown = useRef<PageRequest | null>(null);
  const quiet = useRef({ until: 0, next: FIRST_QUIET_MS });

  const reply = (id: number, text: string | null) =>
    frame.current?.contentWindow?.postMessage(
      { termix: "vscode", id, text },
      "*",
    );

  const show = (next: PageRequest | null) => {
    shown.current = next;
    setArmed(false);
    setRequest(next);
  };

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      // Its origin is always "null", so only the window tells the page apart.
      if (!event.source || event.source !== frame.current?.contentWindow)
        return;
      const next = readPageRequest(event.data, location.host);
      if (!next) return;
      if (!shown.current && Date.now() >= quiet.current.until) show(next);
      else if (next.kind === "paste") reply(next.id, null);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frame]);

  useEffect(() => {
    if (!request) return;
    const timer = setTimeout(() => setArmed(true), ARM_AFTER_MS);
    return () => clearTimeout(timer);
  }, [request]);

  if (!request) return null;

  const dismiss = () => {
    if (request.kind === "paste") reply(request.id, null);
    const { next } = quiet.current;
    quiet.current = {
      until: Date.now() + next,
      next: Math.min(next * 2, MAX_QUIET_MS),
    };
    show(null);
  };
  const accept = async () => {
    quiet.current = { until: 0, next: FIRST_QUIET_MS };
    show(null);
    if (request.kind === "open")
      window.open(request.url, "_blank", "noopener,noreferrer");
    if (request.kind === "save") saveBlob(request.name, request.blob);
    if (request.kind === "paste")
      reply(request.id, await navigator.clipboard.readText().catch(() => null));
  };

  return (
    <div
      role="alert"
      className="flex items-center gap-3 border-b border-border bg-background px-3 py-1 text-xs text-foreground"
    >
      <span className="min-w-0 flex-1 break-all">
        {t(`ask.${request.kind}`, {
          url: request.kind === "open" ? request.url : "",
          name: request.kind === "save" ? request.name : "",
          interpolation: { escapeValue: false },
        })}
      </span>
      {request.kind !== "window" && (
        <button
          type="button"
          className={BUTTON}
          disabled={!armed}
          onClick={() => void accept()}
        >
          {t(`ask.${request.kind}Accept`)}
        </button>
      )}
      <button type="button" className={BUTTON} onClick={dismiss}>
        {t("ask.dismiss")}
      </button>
    </div>
  );
}
