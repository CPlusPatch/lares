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
tracks, so new files get left out. The first run also downloads the 670 MB speech-to-text model into
the Nix store, for the replay below.

A few tests don't run by default:

- `deno task test:live` talks to the real Agent SDK on Haiku, so it needs network and a Claude Code
  login. Set `LARES_LIVE_RUNS=5` to repeat each test and catch flaky ones.
- The speech tests on real models skip until the model is in the cache. Running `lares-speech stt`
  or `lares-speech tts` once downloads it. The satellite's skip until `lares-satellite listen` has
  run once.

## Replay

The replay plays recorded utterances through the core and a real speech-to-text service, and checks
what was heard and which tools were called. It uses the services in your config, so set up
`[speech.stt]` first (see the [README](README.md#speech-services)). With `[speech.tts]` it also
reports the time to the first audio and to the first audio of the reply, and says whether the first
audio's median is within the 1500 ms budget. The budget doesn't change the result.

```sh
deno task replay                  # the corpus in tests/replay
deno task replay ~/lares-corpus   # another one
deno task replay --live           # with Claude instead of a scripted brain
```

It fails when the word error rate is over the corpus's `max_wer`, when a turn fails, or when a case
doesn't make exactly the tool calls the corpus lists. `--config` picks another config file. The
scripted brain makes the calls the corpus expects, so without `--live` a run tests speech
recognition, policy and spoken confirmations, but not which tools Claude picks. `--live` needs a
Claude Code login and uses your quota.

A corpus is a directory with a `corpus.toml` and WAV files, which must be 16 kHz mono 16-bit PCM. To
add a case to `tests/replay`, make the clip, then describe it in `corpus.toml`:

```sh
deno task lares say "What time is it?" --out /tmp/time.wav
ffmpeg -i /tmp/time.wav -ar 16000 -ac 1 tests/replay/time.wav
```

Speech-to-text writes numbers as digits or as words. List the other spellings of a case's `text` in
`also`, and the closest one counts.

A case also says who should answer it with `route`: `"brain"` (the default), `"control"` for a
control word like "stop", or `"home_assistant"` for a phrase Home Assistant's fast path handles. The
replay fakes Home Assistant, answering exactly the phrases of the `home_assistant` cases, and a turn
that takes another route fails.

### Record your own voice

`tests/replay/prompts/en` and `fr` hold sentences to read aloud. Copy one out of the repo, then
record it with the microphone and wake word from your satellite config:

```sh
cp -r tests/replay/prompts/en ~/lares-corpus
uv run lares-satellite record ~/lares-corpus
deno task replay ~/lares-corpus
```

Stop `lares-satellite run` first, or it answers too. `record` shows one sentence at a time and saves
the audio the core would get. After each take, press Enter to keep it, or type `p` to hear it, `r`
to redo it, `s` to skip it or `q` to quit. Answers to confirmations, like "yes", have no wake word:
say them after the chime.

Only WAVs that don't exist yet are recorded, so you can quit and carry on later, delete a WAV to
record it again, or add cases to `corpus.toml`. The replay needs every WAV, so delete the cases you
skip. Set `max_wer` just above what your recordings score.

Keep your own recordings out of the repo.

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
