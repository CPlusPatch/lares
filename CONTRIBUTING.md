# Contributing

## Setup

Work inside `nix develop` (direnv picks it up through `.envrc`). It provides Deno, uv and Python
3.12, and sets `LD_LIBRARY_PATH` so sherpa-onnx can find its native libraries. Outside it, the
speech code won't import.

```sh
deno install
uv sync --all-packages
```

Plain `uv sync` won't install the workspace packages, so keep `--all-packages`.

## Checks

```sh
deno task fmt && deno task lint && deno task check && deno task test
uv run ruff format && uv run ruff check && uv run pyright && uv run pytest
nix flake check path:.
```

The last one runs everything CI does, in a Nix build. Without `path:`, Nix only sees files Git
tracks, so new files get left out.

A few tests don't run by default:

- `deno task test:live` talks to the real Agent SDK on Haiku, so it needs network and a Claude Code
  login. Set `LARES_LIVE_RUNS=5` to repeat each test and catch flaky ones.
- The speech tests on real models skip until the model is in the cache. Running `lares-speech stt`
  or `lares-speech tts` once downloads it.

## Schemas

The JSON Schemas in `packages/protocol/schemas/` and `packages/core/schemas/` are generated from the
Zod schemas. Run `deno task schemas` after changing one, or the tests will tell you they're stale.

## Dependencies

When `deno.lock` changes, the hash in `nix/deps.nix` has to change too. Set it to a fake hash, run
`nix build .#deps` and copy in the hash it reports. If you keep the old hash, Nix reuses the old
output and the build passes when it shouldn't.

Python packages come from `uv.lock` through uv2nix (`nix/python.nix`). Wheels that ship native
libraries sometimes need an `autoPatchelfHook` override there, as sherpa-onnx does, so run
`nix flake check path:.` after adding one.

## Conventions

- TypeScript uses arrow functions, never `function`. The `lares/prefer-arrow-functions` lint rule
  catches it.
- Python tests go in `python/<package>/tests/`. pytest-asyncio runs in auto mode, so async tests
  don't need a marker.
- Wyoming tests use fake models and listen on unix sockets in `tmp_path` rather than TCP ports.

## Commits

Use [Conventional Commits](https://www.conventionalcommits.org/) with a one-line subject and no
body. Scope by package (`core`, `protocol`, `speech`, `tools-desktop` and so on), and leave the
scope off for build, Nix and docs changes that cover the whole repo:

```text
feat(speech): Add Piper TTS service
build: Add sherpa-onnx with Nix library patching
```

One logical change per commit.
