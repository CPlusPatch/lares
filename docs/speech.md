# Speech services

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
core's config (see [Name and languages](assistant.md#name-and-languages)).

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
