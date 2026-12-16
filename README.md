# Lares

A household voice assistant. The core is TypeScript on Deno; audio capture and model inference run
in Python workers.

It's text-only so far. `lares chat` talks to the core over WebSocket, the brain is the Claude Agent
SDK, and the built-in tools are time, calculator and memory notes. Saving or deleting a note asks
for a yes or no first.

## Layout

| Path                      | What it is                                      |
| ------------------------- | ----------------------------------------------- |
| `packages/protocol`       | Message schemas shared by every process         |
| `packages/core`           | The core process                                |
| `packages/tools-*`        | MCP tool servers                                |
| `packages/dashboard`      | Web UI served by the core                       |
| `packages/endpoint-web`   | Browser endpoint                                |
| `python/lares_speech`     | Wyoming speech services                         |
| `python/lares_satellite`  | Desktop endpoint                                |
| `python/lares_wake_train` | Wake-word training                              |
| `lint/`                   | Lint rules `deno lint` has no built-in rule for |
| `nix/`                    | Dev shell, dependency vendoring and checks      |

## Development

`nix develop` (or direnv) gives Deno, uv and Python 3.12.

```sh
deno install            # vendor TypeScript dependencies
uv sync --all-packages  # create .venv with every Python package
deno task test
uv run ruff check && uv run pyright && uv run pytest
nix flake check         # everything CI runs
```

`deno task test:live` runs the real Agent SDK brain on Haiku. It needs network and a Claude Code
login. Set `LARES_LIVE_RUNS=5` to run each test five times and look for flaky ones.

When `deno.lock` changes, set the hash in `nix/deps.nix` to a fake one, then replace it with the one
`nix build .#deps` reports. With the old hash, Nix reuses the old output and the build passes.

### Running

Make a token for a device and add the printed snippet to `~/.config/lares/config.toml`:

```sh
deno task lares token laptop
```

Start the core, then chat from another terminal with the token it printed:

```sh
deno task lares serve
LARES_TOKEN=lrs_... deno task lares chat
```

`chat` connects to `ws://127.0.0.1:7770` as the device named after your hostname. Use `--url` and
`--device` to change that.

In `chat`, type yes or no (or oui or non) to answer a confirmation. Ctrl+C cancels the current
reply, and exits when nothing is running. `serve --config <path>` overrides the config file path.
