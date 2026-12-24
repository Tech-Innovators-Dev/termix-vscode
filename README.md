# Remote VS Code for Termix

Open a web-based VS Code workspace on any saved SSH host, in a Termix tab.

Termix connects to the host over its saved SSH login, starts [code-server](https://github.com/coder/code-server)
bound to `127.0.0.1` there, and proxies it into the tab. Nothing listens on the Termix server, and closing the tab
stops the remote process.

> This is a community plugin. It is not made or endorsed by the Termix project.

## Features

- Open VS Code on a host from its **Open in VS Code** button, with no setup on the host beyond code-server itself
- Name the folders and `.code-workspace` files you use on a host and pick one from a menu
- Reopens the last workspace you used on a host, or asks when there is no history
- Several workspaces open on one host at the same time
- Sessions belong to the user who started them, are capped per user, stop when idle, and are cleaned up on the host
  even if Termix goes away

## Requirements

- Termix 26.12.2 or newer. On 26.11.1 and older use version 1.1.1
- [code-server](https://coder.com/docs/code-server/install) installed on the host, on the SSH user's `PATH` or set in the
  host's **code-server path** setting
- Connect access to the host and the `termix-vscode.use` permission (granted to the admin and user roles by default)

## Install

- **From the community registry** (once listed): an admin turns on **Community** under Plugins, Registries, then
  installs **Remote VS Code** from Browse.
- **From your own registry**: see [docs/registry.md](docs/registry.md).
- **Updating from 1.1.1**: install the new version over it, from the same place it came from. Do not uninstall first,
  that deletes the host settings and the recent workspaces.
- **From a file**: turn on Plugin developer mode (Settings, General), then Plugins, Install from file, and pick the
  `.tmxplug` from a release. Plugins installed this way are marked unverified.

## Use

1. In the host's settings, open the **Remote VS Code** section. Optionally list **Workspaces**, one per line as
   `Name = path`, and set the **Default workspace**:

   ```
   API = ~/work/api
   Infra = ~/work/infra/infra.code-workspace
   ```

2. Click the host's **Open in VS Code** button. With named workspaces it opens a menu (**Last used**, each workspace,
   **Other path…**). Without any it opens the last workspace, or asks.

More detail is in [docs/index.md](docs/index.md).

## What it asks for, and why

| Capability        | Why                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------- |
| `ssh:connect`     | Runs a short shell script on the host to find and start code-server, and carries traffic |
| `credentials:use` | Connects with the host's saved login, as Termix's own terminal does. It never sees it    |
| `network:serve`   | Serves the proxied VS Code page and its WebSockets under `/plugin-api` and `/plugin-ws`  |
| `ui:surface`      | Adds the tab, the host button and the command palette entries                            |
| `hosts:read`      | Lists the hosts' named workspaces in the command palette and checks access to a host     |

It makes no outbound requests, collects no telemetry, and downloads and runs nothing at runtime. The scripts it runs on
the host are in [`src/backend/remote-scripts.ts`](src/backend/remote-scripts.ts); every value in them is quoted, and
`npm test` checks that hostile paths are treated as data.

## Security

Read this before you enable it.

- **It runs a code-server on your host and gives the signed-in Termix user a full editor and terminal there**, with
  the privileges of the host's SSH user. That is the point of the plugin, so grant `termix-vscode.use` accordingly.
- **code-server listens on `127.0.0.1` on the host and asks for a password**, a random one per session that the plugin
  makes and uses itself. Nothing on the network reaches it, and other local users of the host get only its login page.
  Root on the host, and programs running as the SSH user, can read the password.
- In Termix, only the user who started a session can open it, from a login and not with an API key. Of a request's headers only a short list is forwarded to
  the host, without cookies, logins or what a proxy in front of Termix adds about you.
- **The editor page runs in a sandbox with an origin of its own.** Script in a workspace, an extension or a
  compromised host cannot read your Termix login or call Termix as you. The page has no login: its address carries a
  random ticket for that one session, which works only while the signed-in tab holds the session. Logging out, or
  losing the permission or the access to the host, ends it.
- Tickets, and the short lived tokens Termix gives its plugin frames, are part of addresses, so they appear in the access
  logs of Termix and of a proxy in front of it. Treat those logs as private.
- An open VS Code tab counts as activity, so it keeps your Termix login from ending for being idle.
- Closing the tab stops the session, also when the browser goes away. A session with no open socket and no request for 15 minutes is stopped. If
  Termix dies, a small watchdog on the host stops code-server once its heartbeat is three minutes old.

## What does not work in the tab

The sandbox that protects your Termix login also takes these from VS Code:

- Markdown previews, extension pages and other webviews stay blank
- New windows
- Extensions that run only in the browser
- Reloading the VS Code page forgets which editors were open

Links to other sites, downloads and Paste from a menu work, but the tab asks before each one. Pasting with the keyboard
does not ask.

To report a vulnerability, use GitHub's private vulnerability reporting on this repository (see
[SECURITY.md](SECURITY.md)).

## Development

```bash
npm ci
npm run build       # build into dist/
npm test            # unit, integration and (when available) browser tests
npm run typecheck
npm run validate
npm run format:check
```

The browser tests need Chrome or Chromium; set `CHROME_PATH` when it is not in a usual place.

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Apache License 2.0. Third-party notices are in [NOTICE](NOTICE).
