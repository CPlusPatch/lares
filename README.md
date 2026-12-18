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

It knows the time, does maths and keeps notes, and asks before saving, changing or deleting one.
Notes it should always keep in mind are part of every conversation (up to 20), and it looks up the
rest when needed. The core takes voice from endpoints with a microphone and speaks on those with a
speaker, once the speech services are configured. The endpoints so far are a text chat and a desktop
satellite.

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

## Docs

| Page                                             | What it covers                                     |
| ------------------------------------------------ | -------------------------------------------------- |
| [Assistant and conversations](docs/assistant.md) | Name, languages, conversation scope and timeout    |
| [Home Assistant](docs/home-assistant.md)         | Letting Home Assistant answer requests first       |
| [Tool servers](docs/tool-servers.md)             | MCP servers and their tools' effect classes        |
| [Speech services](docs/speech.md)                | Speech-to-text and text-to-speech                  |
| [Desktop satellite](docs/satellite.md)           | The desktop voice endpoint, wake word and settings |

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
| `python/lares_satellite`  | Desktop voice endpoint                   |
| `python/lares_wake_train` | Wake word training (empty for now)       |
| `tests/replay`            | Recorded utterances and expected results |
| `docs/`                   | Setup and config guides                  |
| `lint/`                   | Extra lint rules                         |
| `nix/`                    | Dev shell, vendored dependencies, checks |

## License

[AGPL-3.0-or-later](LICENSE).
