# Changelog

## 2.0.0

Needs Termix 26.12.2 or newer. Termix 26.11.1 and older keep 1.1.1. Install this version over the old one: uninstalling first deletes the plugin's settings.

### Added

- A tab whose session ended says so and offers to open it again.

### Changed

- Runs on plugin API 2: the backend in its own process, the tab in a sandboxed frame.
- Asks for the `hosts:read` capability, for the named workspaces in the command palette and to check access to a host.
- VS Code asks in the tab before it opens a link, saves a file to your computer, or pastes from a menu.
- Closing the browser ends the session within seconds instead of after 15 idle minutes.

### Fixed

- Termix 26.11.2 and newer no longer refuse the plugin as made for an older Termix.
- Opening VS Code no longer fails when another program on the host takes the chosen port first; it tries another one.
- Stopping a session on a host without `setsid`, such as macOS, no longer leaves code-server's child processes running.

### Security

- The VS Code page runs in an origin of its own. Nothing served by a host can use your Termix login any more.
- A host can no longer set cookies for Termix or clear them, and gets none of the headers a proxy adds about you.
- code-server asks for a password, a random one per session that the plugin uses by itself, so other users of the host can no longer open your editor and terminal.
- The session's folder on the host is closed to other users.
- Logging out, or losing the permission or the access to the host, ends open sessions.
- API keys can no longer start or open a session.

### Removed

- In the sandbox, VS Code cannot show Markdown previews and extension pages, or open new windows.

## 1.1.1

### Changed

- The "code-server is not installed" screen links to the install guide instead of showing an install command.

## 1.1.0

### Added

- Choose what VS Code opens. Each host can list named workspaces (folders or `.code-workspace` files) in its settings, one `Name = path` per line.
- The tab opens the last workspace used on that host. With no history it asks, offering the host's named workspaces, recent paths, and a path field filled with the host's default workspace.
- The host's "Open in VS Code" button lists **Last used**, each named workspace and **Other path…**. Tabs opened from a named workspace are labelled `host · workspace`. Named workspaces are also in the command palette, and "Open VS Code at a path…" always asks.
- A path that is not on the host is reported and forgotten instead of opening the wrong folder.

### Fixed

- Opening a second VS Code session on the same host as the same user no longer fails: each session now has its own code-server data directory, sharing settings and extensions.
- code-server's own "last opened folder" no longer overrides the workspace you chose.
- Stopping a session now ends code-server's child processes too, and the host watchdog with it.
- A single file is refused with an explanation, since code-server opens an empty window for it.

## 1.0.0

### Added

- Open a web-based VS Code workspace (code-server) on a saved SSH host, in a tab.
- Per-host settings for the code-server path and the default workspace.
- Sessions belong to the user who started them, are limited to five per user, stop when idle, and are
  stopped on the host by a watchdog if Termix goes away.
