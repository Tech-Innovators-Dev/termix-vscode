import { useState } from "react";
import { useTranslation } from "@termix-ssh/plugin-sdk/frontend";

const DISMISSED_KEY = "vscode.limitsDismissed";

/** Says what the sandboxed page cannot show, since a blank preview looks like a fault. */
export function LimitsNotice() {
  const { t } = useTranslation();
  const [dismissed, setDismissed] = useState(
    () => localStorage.getItem(DISMISSED_KEY) === "1",
  );
  if (dismissed) return null;
  return (
    <div
      role="note"
      className="flex items-center gap-3 border-b border-border bg-background px-3 py-1 text-xs text-muted-foreground"
    >
      <span className="flex-1">{t("tab.limits")}</span>
      <button
        type="button"
        className="border border-border px-2 py-0.5 text-foreground"
        onClick={() => {
          localStorage.setItem(DISMISSED_KEY, "1");
          setDismissed(true);
        }}
      >
        {t("tab.limitsDismiss")}
      </button>
    </div>
  );
}
