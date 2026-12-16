---
description: Start or stop a local web app preview for another device
agent: build
---

Run the local preview for this OpenCode project.

Arguments: `$ARGUMENTS`

- No arguments means Tailscale and the project's documented entry path, or `/`.
- A path beginning with `/` selects the page (including its query or fragment).
- `--lan` selects Wi-Fi/LAN instead of Tailscale. `--lan-ip <address>` selects
  a specific local interface in LAN mode.
- `stop` stops the preview in this OpenCode project location.

Use the normal shell tool with the OpenCode location as its working directory.
For `stop`, run `node "$HOME/.config/opencode/commands/preview.mjs" stop` without
looking for an app to launch.

For a start, read the project's documented dev command, entry path, and port.
Check package scripts or framework configuration as needed. Ask which app or
command to use if the project is ambiguous. Use an already installed runtime
and dependencies; follow normal approval rules for any setup.

Run the helper with a shell tool timeout of at least 90 seconds:

```sh
node "$HOME/.config/opencode/commands/preview.mjs" start \
  --port <app-port> --path '<app-path>' -- <dev-command-and-arguments>
```

Add `--lan` and, when specified, `--lan-ip <address>` before `--`. Use
`node "$HOME/.config/opencode/commands/preview.mjs" lan-addresses` if there
are multiple addresses; ask which one to use if the correct LAN is unclear.
For an app in a subdirectory, pass `--cwd <app-directory>` and keep the shell
tool's working directory at the OpenCode location so `stop` finds the preview.

Use the project's documented foreground dev command and way to set the listening
host and port. The helper sets `HOST` and `PORT` for the app. For a framework
that needs flags, use a trusted command with `sh -c` and quote the variables,
for example:

```sh
node "$HOME/.config/opencode/commands/preview.mjs" start --port 5173 -- \
  sh -c 'export __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS="$PREVIEW_PUBLIC_HOST"
    exec npm run dev -- --host "$HOST" --port "$PORT" --strictPort'
```

Treat the provided page path and LAN address as data and quote them as separate
shell arguments. Use the exact host selected by the helper (loopback in Tailscale
mode); do not add a wildcard host, disable host checks, or edit project files
just to start the preview. If a framework needs a public host or origin, use
`PREVIEW_PUBLIC_HOST` or `PREVIEW_ORIGIN` as its exact value.

On success, give the user the helper's clickable URL, host or IP, port, and path.
Mention `/preview stop`. If startup fails, inspect the log path from the helper
to diagnose it, and report any setup the user needs to complete. A LAN link needs
a device on the same accessible network; a Tailscale link needs a device with
tailnet access.
