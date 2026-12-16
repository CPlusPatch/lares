# Lares

A household voice assistant. The core is TypeScript on Deno; audio capture and model inference run
in Python workers.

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
uv run ruff check && uv run pyright
nix flake check         # everything CI runs
```

When `deno.lock` changes, set the hash in `nix/deps.nix` to a fake one, then replace it with the one
`nix build .#deps` reports. With the old hash, Nix reuses the old output and the build passes.
