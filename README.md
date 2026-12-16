# Lares

[![License badge][]][License] [![Deno badge][]][Deno] [![Python badge][]][Python]
[![Nix badge][]][Nix]

<picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img align="right" src="assets/logo-light.svg" alt="Lares logo: a house with sound bars" height="150">
</picture>

Lares is a voice assistant for the house. The core runs on [Deno][Deno], Claude does the thinking
through the [Agent SDK](https://github.com/anthropics/claude-agent-sdk-typescript), and the speech
models run as [Wyoming](https://github.com/OHF-Voice/wyoming) services in Python.

It knows the time, does maths and keeps notes, and asks before saving or deleting one. The core
takes voice from endpoints with a microphone and speaks on those with a speaker, once the speech
services are configured. The only endpoint so far is a text chat.

To work on it, read [CONTRIBUTING.md](CONTRIBUTING.md).

[License badge]: https://img.shields.io/badge/license-AGPL--3.0--or--later-4F7A5C
[License]: LICENSE
[Deno badge]: https://img.shields.io/badge/Deno-2.9-4F7A5C?logo=deno
[Deno]: https://deno.com
[Python badge]: https://img.shields.io/badge/Python-3.12-4F7A5C?logo=python&logoColor=white
[Python]: https://www.python.org
[Nix badge]: https://img.shields.io/badge/Nix-flake-4F7A5C?logo=nixos&logoColor=white
[Nix]: https://nixos.org

## Running it

You need Nix with flakes and a Claude Code login. Everything else comes from the dev shell:

```sh
nix develop
deno install
uv sync --all-packages
```

Create a token for your device, then paste the snippet it prints into `~/.config/lares/config.toml`:

```sh
deno task lares token laptop
```

Start the core in one terminal and chat in another:

```sh
deno task lares serve
LARES_TOKEN=lrs_... deno task lares chat
```

By default `chat` connects to `ws://127.0.0.1:7770` and names the device after your hostname
(`--url` and `--device` change that). When Lares asks for confirmation, answer yes or no (oui and
non work too). Ctrl+C stops the current reply, or quits if there isn't one.

To give the assistant another name, set it in the config:

```toml
[assistant]
name = "Jeeves"
```

Lares remembers the conversation across turns, reconnects and restarts, including turns you
cancelled. Each device has its own conversation by default. With `scope = "house"` all devices share
one, and a device waits for another's turn to end before its own starts. A conversation ends after
`idle_timeout_min` minutes without a turn (default 240), and the next turn starts a new one.

```toml
[conversation]
scope = "house"
idle_timeout_min = 60
```

The transcripts are kept in Lares' database. Claude Code also keeps its own copy under
`~/.claude/projects`.

## Speech services

Home Assistant or any other Wyoming client can use the speech services too. Run them from inside
`nix develop`:

```sh
uv run lares-speech stt   # Parakeet TDT 0.6B v3, on tcp://127.0.0.1:10300
uv run lares-speech tts   # Piper with the jarvis-high voice, on tcp://127.0.0.1:10200
```

The first run downloads the model to `~/.cache/lares/models` (about 670 MB for STT and 114 MB for
TTS). Models load on the first request and unload after two minutes without one. `--help` lists the
options.

The core can start the services and check them. Add them to `~/.config/lares/config.toml`:

```toml
[speech.stt]
command = ["uv", "run", "lares-speech", "stt"]

[speech.tts]
uri = "tcp://127.0.0.1:10200"
```

With `command`, the core runs the program from its own working directory, adds `--uri` with a
private unix socket, and stops it on exit. With `uri`, it connects to a service you run yourself. A
TTS service must support streaming synthesis. `deno task lares serve` starts them and logs when each
is ready. To try them on their own:

```sh
deno task lares transcribe recording.wav
deno task lares say "Good evening." --out hello.wav
```

## Layout

| Path                      | What's in it                             |
| ------------------------- | ---------------------------------------- |
| `packages/protocol`       | Message schemas every process shares     |
| `packages/core`           | The core                                 |
| `packages/tools-*`        | MCP tool servers (empty for now)         |
| `packages/dashboard`      | Web UI (empty for now)                   |
| `packages/endpoint-web`   | Browser endpoint (empty for now)         |
| `python/lares_models`     | Model downloader shared by Python code   |
| `python/lares_speech`     | Speech services                          |
| `python/lares_satellite`  | Desktop endpoint (empty for now)         |
| `python/lares_wake_train` | Wake word training (empty for now)       |
| `tests/replay`            | Recorded utterances and expected results |
| `lint/`                   | Extra lint rules                         |
| `nix/`                    | Dev shell, vendored dependencies, checks |

## License

[AGPL-3.0-or-later](LICENSE).
