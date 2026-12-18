# Tool servers

`lares serve` can start MCP servers over stdio and offer their tools to Claude. Each server is a
child process, and the core stops it on exit. Add one to `~/.config/lares/config.toml`:

```toml
[tools.servers.desktop]
command = ["deno", "run", "packages/tools-desktop/main.ts"]
env = ["DBUS_SESSION_BUS_ADDRESS"] # core variables to pass on, on top of a safe default set
effect_class = "local_write"       # default for this server's tools
timeout_s = 30                     # per call, up to 600

[tools.servers.desktop.tools.lock_screen] # the server's own tool name
effect_class = "local_write"
timeout_s = 5
```

The server name starts with a letter and has only lowercase letters and digits. A tool is named
`<server>_<tool>` with other characters turned into `_`, like `desktop_lock_screen`, so use that
name in `[policy.tools]`.

A tool's effect class is the first of these that applies:

1. `effect_class` in its `[tools.servers.<name>.tools.<tool>]` section.
2. `_meta["lares/effect_class"]` in the server's tool listing.
3. `effect_class` of the server.
4. `read` if the tool has the `readOnlyHint` annotation, else `external_write`.

Servers start in the background, so a slow one doesn't delay the core. If one fails to start or
exits, the core logs it and its tools are gone until the core restarts. Tools with an input schema
that isn't an object are skipped with a warning.
