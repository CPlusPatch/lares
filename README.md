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

To give the assistant another name, set it in the config:

```toml
[assistant]
name = "Jeeves"
languages = ["en", "fr"]
```

`languages` lists the languages Lares speaks. It replies in the language you use, and the
text-to-speech service gets that language to pick the voice. The first is the default, and the
default list is `["en"]`. Voices exist for `en` and `fr`, and the French voice is a 63 MB download.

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

## Home Assistant

Lares can offer each request to Home Assistant's conversation agent before Claude sees it. If Home
Assistant handles it, like "turn off the kitchen light", its reply is spoken and Claude isn't
called. If it doesn't handle the request, fails or takes over 2 seconds, Claude answers. Claude
learns of the requests Home Assistant handled at the start of its next turn in the same
conversation. That memory is lost when the core restarts. "Start over" clears it.

Create a long-lived access token in your Home Assistant profile and save it in a file only you can
read (`chmod 600`). Then set the URL and the file:

```toml
[home_assistant]
url = "http://homeassistant.local:8123"
token_file = "/home/you/.config/lares/ha-token"
agent_id = "conversation.home_assistant" # the default
fast_path = true                         # false turns it off
min_confidence = 0.5                     # skips spoken requests heard with less
```

`url` and `token_file` go together. `min_confidence` is the speech-to-text confidence, from 0 to 1.
Typed requests have none, so they are always offered.

## Tool servers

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

## Speech services

Home Assistant or any other Wyoming client can use the speech services too. Run them from inside
`nix develop`:

```sh
uv run lares-speech stt   # Parakeet TDT 0.6B v3, on tcp://127.0.0.1:10300
uv run lares-speech tts   # Piper with the jarvis-high voice, on tcp://127.0.0.1:10200
```

The first run downloads the model to `~/.cache/lares/models` (about 670 MB for STT and 114 MB for
TTS). STT loads its model when an utterance's audio starts, and TTS when the core sends
`lares-preload` on a wake or at the first request. Both unload after two minutes idle. `--help`
lists the options.

Both services take `--languages en,fr`, and the first language is the default. The English voice is
jarvis-high and the French one is fr_FR-siwis-medium. Pass the same list as `languages` in the
core's config.

The core can start the services and check them. Add them to `~/.config/lares/config.toml`:

```toml
[speech.stt]
command = ["uv", "run", "lares-speech", "stt"]

[speech.tts]
uri = "tcp://127.0.0.1:10200"
```

With `command`, the core runs the program from its own working directory, adds `--uri` with a
private unix socket and `--languages` from `languages`, and stops it on exit. With `uri`, it
connects to a service you run yourself, so start it with `--languages` too. A TTS service must
support streaming synthesis. `deno task lares serve` starts them and logs when each is ready. To try
them on their own:

```sh
deno task lares transcribe recording.wav
deno task lares say "Good evening." --out hello.wav
```

## Desktop satellite

The satellite is the desktop's voice endpoint. It listens for the wake word, sends what you say to
the core and plays the reply. Run it from inside `nix develop`, which provides PipeWire's command
line tools, `playerctl` and `wpctl`.

Set it up once:

1. Make a token named after the desktop's hostname (or `[core] device` in the satellite's config),
   and add the snippet it prints to the core's config:

   ```sh
   deno task lares token "$(hostname)"
   ```

2. Put the token in a file only you can read, and name it in `~/.config/lares/satellite.toml`.
   `LARES_TOKEN` works too.

   ```sh
   echo lrs_... > ~/.config/lares/satellite.token
   chmod 600 ~/.config/lares/satellite.token
   ```

   ```toml
   [core]
   token_file = "satellite.token" # relative to satellite.toml
   ```

3. Configure `[speech.stt]` and `[speech.tts]` in the core, as in
   [Speech services](#speech-services).

Then start the core and the satellite:

```sh
deno task lares serve
uv run lares-satellite run
```

The first run downloads the wake word and voice activity models (about 6 MB) to
`~/.cache/lares/models`.

- Say the wake word ("hey jarvis"), then your request. A chime tells you it's listening.
- After a reply, it listens for a follow-up without the wake word: 4 seconds after a statement and 6
  after a question or a confirmation. When nothing is said, it plays a closing chime and goes back
  to waiting for the wake word.
- When you say thanks or that you're done, it replies and stops listening without waiting for a
  follow-up.
- The wake word interrupts Lares while it thinks or speaks.
- Before a web search or page fetch, it says a short line like "One moment."
- If a reply takes more than 3 seconds, a quiet tick every 3 seconds tells you it's still working.
- While you talk, other audio fades out and players pause. Both come back when the conversation
  ends, and also when the satellite exits. `on_wake = "duck"` only lowers the volume, and `"off"`
  leaves other audio alone.

`listen` shows wake word scores without connecting to the core, to pick a threshold:

```sh
uv run lares-satellite listen
```

It prints what it hears:

```text
19:22:05  near  0.41
19:22:31  wake  0.93
19:22:34  heard 2.1 s
```

- `wake` is a score at or above the threshold. The satellite then waits for you to finish speaking.
- `near` is a score that peaked between 0.1 and the threshold, with its highest value.
- `heard` is how long after the wake word you stopped speaking. `no speech` means you didn't speak.

To pick a threshold, say the wake word a few times and talk or play audio as you normally would. Set
the threshold above the highest `near` scores from normal sound and below the `wake` scores you want
to catch. To score recordings instead, pass WAV files (16 kHz mono, 16-bit). Each line shows the
peak score, and the last line counts how many would wake:

```sh
uv run lares-satellite listen --threshold 0.7 recordings/*.wav
```

```text
0.97  yes  recordings/one.wav
0.31  no   recordings/two.wav
1 of 2 would wake at 0.7
```

Settings live in `~/.config/lares/satellite.toml`. The flags `--config`, `--threshold`, `--model`,
`--personal-head` and `--device` override it, for every command. `run` also takes `--url`. These are
the defaults:

```toml
[core]
url = "ws://127.0.0.1:7770"
device = "" # must match the name the token was made for, "" is the hostname
token_file = "" # relative to satellite.toml

[audio]
capture_device = "" # a PipeWire node.name, "" is the default source
playback_device = "" # same, "" is the default sink
echo_cancellation = "none" # what the core is told: none, basic or good
playback_tail_s = 0.5 # how long to ignore the microphone after the chime that opens a follow-up window
chimes = true

[wake]
model = "hey_jarvis" # or the path to an openWakeWord .onnx head
phrase = "hey jarvis" # what the model listens for, so the core can strip it from your request
personal_head = "" # the path to a personal head .npz, used instead of model
threshold = 0.5

[vad]
threshold = 0.5
silence_s = 0.5 # silence that ends an utterance
start_timeout_s = 5.0 # how long to wait for speech after the wake word
max_s = 15.0 # the longest utterance, counted from the wake word

[media]
on_wake = "fade" # fade, duck or off
duck_level = 0.4 # the volume fraction left by duck

[follow_up]
question_s = 6.0 # listening time after a question or a wake word with no request, 0 for none
reply_s = 4.0 # listening time after a statement, 0 for none
```

A personal head is trained on one voice, so it needs its own threshold. Don't reuse the one you
picked for the stock model.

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
| `lint/`                   | Extra lint rules                         |
| `nix/`                    | Dev shell, vendored dependencies, checks |

## License

[AGPL-3.0-or-later](LICENSE).
