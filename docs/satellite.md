# Desktop satellite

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

3. Configure `[speech.stt]` and `[speech.tts]` in the core, as in [Speech services](speech.md).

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
