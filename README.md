# Lares

A voice assistant for the house. The core is written in TypeScript and runs on Deno, Claude does the
thinking through the Agent SDK, and the speech models run as separate Python services.

Right now you can only talk to it by text, using `lares chat`. It knows the time, can do maths and
keeps notes, and it asks before saving or deleting one. Voice is being built: speech-to-text and
text-to-speech work on their own, but the core doesn't call them yet.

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

## Speech services

The speech services speak [Wyoming](https://github.com/OHF-Voice/wyoming), so Home Assistant or any
other Wyoming client can use them too. Run them from inside `nix develop`:

```sh
uv run lares-speech stt   # Parakeet TDT 0.6B v3, on tcp://127.0.0.1:10300
uv run lares-speech tts   # Piper with the jarvis-high voice, on tcp://127.0.0.1:10200
```

The first run downloads the model to `~/.cache/lares/models` (about 670 MB for STT and 114 MB for
TTS). Models load on the first request and unload after two minutes without one. `--help` lists the
options.

## Layout

| Path                      | What's in it                             |
| ------------------------- | ---------------------------------------- |
| `packages/protocol`       | Message schemas every process shares     |
| `packages/core`           | The core                                 |
| `packages/tools-*`        | MCP tool servers (empty for now)         |
| `packages/dashboard`      | Web UI (empty for now)                   |
| `packages/endpoint-web`   | Browser endpoint (empty for now)         |
| `python/lares_speech`     | Speech services                          |
| `python/lares_satellite`  | Desktop endpoint (empty for now)         |
| `python/lares_wake_train` | Wake word training (empty for now)       |
| `lint/`                   | Extra lint rules                         |
| `nix/`                    | Dev shell, vendored dependencies, checks |

If you want to work on it, read [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[AGPL-3.0-or-later](LICENSE).
