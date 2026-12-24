# Remote VS Code

Opens a VS Code workspace in a tab by starting `code-server` on the host over its saved SSH connection and
proxying it through Termix.

## Requirements

`code-server` must be installed on the host, or its path set in the host's VS Code settings. The user needs
the `termix-vscode.use` permission and connect access to the host.

## How it works

- Termix connects with its normal SSH pipeline and starts `code-server` bound to `127.0.0.1` on the host, with a random
  password for the session. The plugin signs in to it over the tunnel; the browser never sees the password or its cookie.
- The tab frames `/plugin-api/termix-vscode/session/<id>/open`. Termix checks the login, the plugin checks that the
  session is yours, and the answer redirects to `/plugin-api/termix-vscode/s/<ticket>/`, where code-server's page and
  files are served through an SSH channel to that loopback port. Nothing listens on the Termix server.
- That page runs in a sandbox with an origin of its own and without a login, so the ticket is what lets it in. A
  small script added to the page gives VS Code the storage it expects and sends its WebSockets to
  `/plugin-ws/termix-vscode/vscode?ticket=<ticket>&path=<path>`.
- The tab holds a signed-in control socket at `/plugin-ws/termix-vscode/lease?session=<id>`. The ticket works only
  while it is held. Every 15 seconds the plugin checks that you still have the permission and access to the host.
- Only a short list of request and response headers passes. The host gets no cookie, no login and nothing a proxy in
  front of Termix adds, and cannot send headers that act on all of Termix's address, such as cookies.

## Choosing what to open

- In a host's settings, **Workspaces** lists folders or `.code-workspace` files, one per line as `Name = path`
  (`API = ~/work/api`). A line with only a path uses its last segment as the name. `~` is expanded on the host.
  **Default workspace** is the fallback path.
- Opening VS Code on a host uses the workspace you opened there last. With no history it asks: your named
  workspaces, your recent paths, and a path field filled with the default workspace.
- With named workspaces, the host's **Open in VS Code** button opens a menu: **Last used**, each named
  workspace, and **Other path…** (which always asks). Without any, the button opens the last workspace, or asks.
  Named workspaces are also in the command palette (**VS Code workspaces**).
- A path that does not exist on the host is reported and dropped from the history. A single file is refused:
  code-server opens folders and `.code-workspace` files only.
- Each tab starts its own code-server with its own data directory, so several workspaces can be open on one host
  at once. Settings and extensions are shared with the host user's regular code-server.

## Lifetime

- Closing the tab stops the session and the remote process. When the browser or the page goes away it follows within
  a few seconds.
- Logging out ends the session at once. When the browser is gone too and cannot answer, its access ends within about
  13 seconds and the remote process after the idle limit.
- When the network drops, the page loses its access after 10 seconds and gets it back when the tab reconnects. The
  session waits 15 minutes for that, with its terminals.
- A session with no open socket and no request for 15 minutes is stopped.
- If the SSH connection drops the session ends in Termix. Termix touches a heartbeat file on the host every
  minute; a small watchdog started with `code-server` stops it and removes `~/.termix/vscode/<id>` once the
  file is three minutes old, so a Termix crash does not leave servers running.
- Each user can have five sessions open at once.

## Limitations

VS Code runs in a sandbox so that nothing on a host can reach your Termix login. Inside it:

- Markdown previews, extension pages and other webviews stay blank.
- VS Code cannot open new windows.
- Links to other sites, downloads and Paste from a menu ask first, in a bar above VS Code. The page cannot do these
  itself, and since a host could be compromised it does not get to decide. Pasting with the keyboard does not ask.
- Extensions that run only in the browser do not start. Those that run on the host do.
- Reloading the VS Code page forgets which editors were open.
