# Notes for AI tools

Remote VS Code is a Termix plugin: it starts code-server on a host over SSH and proxies it into a tab. Read
`README.md` first, and the Termix plugin guide at `node_modules/@termix-ssh/plugin-sdk/PLUGIN-GUIDE.md`.

## Commands

`npm run build`, `npm test`, `npm run typecheck`, `npm run validate`, `npm run format:check`.

## Things that are easy to get wrong

- Core matches WebSocket routes exactly under `/plugin-ws/<id>/<path>` and only nginx-upgrades that prefix. code-server
  opens sockets relative to its page, so `src/backend/page-shim.ts` rewrites them to the one route `/vscode`.
- The page runs in a sandbox with an opaque origin and no login. The ticket in its path lets it in, and every proxied
  answer carries `SANDBOX_CSP`. Never add `allow-same-origin`, and never frame the ticket path directly: core adds
  `_frameToken` to a framed URL, and only the `open` route's redirect keeps it from the page.
- Headers pass in both directions by a list of what may, in `src/backend/proxy.ts`. Response headers act on all of Termix's
  origin whatever the sandbox, so add one only when code-server needs it, and write a 101 yourself.
- What the page asks of the tab (`src/frontend/page-requests.ts`) comes from code a compromised host may control. Check
  `event.source`, never the origin, act only on a click in the tab, and send nothing back but what was clicked for.
- A ticket is only as good as its tab's control socket (`src/backend/lease.ts`). Core closes that socket with 1008 at
  logout. Work started from a closed socket or an answered request may no longer call core, so `stopSession` runs its
  remote part outside of it.
- `validate` warns that `node:http` needs `network:sockets`. It does not here: requests run over an SSH stream from core
  and open no socket. Do not add the capability.
- Every script run on the host goes through `sh -s` on stdin, with each value passed through `shQuote`. `/bin/sh` may be
  dash: use `kill -s TERM -- -PID`, not `kill -TERM -- -PID`.
- code-server's password goes through its environment, never an argument or a file. `code-server-login.ts` signs in through
  the login page and keeps whatever cookie comes back, since its name and contents depend on the version on the host.
- code-server hands a second launch to a running instance that shares its data directory, and ignores the folder it was
  given if it remembers a last-opened one. Each session therefore gets its own `--user-data-dir` (settings and extensions
  linked to the shared ones) and `--ignore-last-opened`.
- A single file cannot be opened (code-server shows an empty window), so the script refuses it.
- Sessions belong to the user who started them. Check ownership on every HTTP and socket path.
- Tests that start real processes must clean them up; `npm test` should leave nothing running.
- Do not add telemetry, network calls or code that is fetched at runtime.
