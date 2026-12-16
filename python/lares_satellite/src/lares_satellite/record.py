"""The `record` command: records the utterances a replay corpus names, one at a time.

Each take gives the frames the endpoint would send the core for the same microphone frames.
"""

import argparse
import asyncio
import sys
import termios
import tomllib
import wave
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

import numpy as np

from lares_satellite.audio import (
    FRAME_SAMPLES,
    SAMPLE_RATE,
    Microphone,
    Speaker,
    check_devices,
)
from lares_satellite.capture import Capture
from lares_satellite.chimes import Chimes
from lares_satellite.config import FollowUpConfig, SatelliteConfig
from lares_satellite.endpoint import WAKE_PRE_ROLL, WINDOW_PRE_ROLL
from lares_satellite.listen import LEAD_IN_SAMPLES, say
from lares_satellite.ports import ChimesPort, DetectorPort
from lares_satellite.setup import build_detector, build_endpointer, resolve_config
from lares_satellite.vad import Status

CORPUS = "corpus.toml"
CHOICES = "Enter to keep, r to redo, p to play, s to skip, q to quit: "

Frames = AsyncIterator[np.ndarray]
Recorder = Callable[["Prompt"], Awaitable[np.ndarray | None]]
Player = Callable[[np.ndarray], Awaitable[None]]
Asker = Callable[[str], Awaitable[str | None]]


class RecordError(Exception):
    pass


@dataclass(frozen=True)
class Prompt:
    path: Path
    text: str
    after_wake: bool


def missing_prompts(directory: Path) -> list[Prompt]:
    """The WAV files `corpus.toml` names that aren't in `directory`, in corpus order."""
    cases = _read_cases(directory / CORPUS)
    prompts: list[Prompt] = []
    seen = set[str]()

    for case in cases:
        wav = _string(case, "wav")
        text = _string(case, "text")
        answer = _string(case, "answer") if "answer" in case else None

        if wav not in seen and not (directory / _file_name(wav)).exists():
            if not text.strip():
                raise RecordError(f"{CORPUS}: the case for {wav} has no text to read aloud")

            prompts.append(Prompt(directory / wav, text, after_wake=True))

        seen.add(wav)
        if answer is not None and answer not in seen:
            seen.add(answer)
            if not (directory / _file_name(answer)).exists():
                spoken = Path(answer).stem.replace("-", " ")
                prompts.append(Prompt(directory / answer, spoken, after_wake=False))

    return prompts


def _read_cases(path: Path) -> list[dict[str, object]]:
    try:
        data = tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, tomllib.TOMLDecodeError) as error:
        raise RecordError(f"Could not read {path}: {error}") from error

    cases = data.get("cases", [])
    if not isinstance(cases, list) or not all(isinstance(case, dict) for case in cases):  # pyright: ignore[reportUnknownVariableType]
        raise RecordError(f"{path}: cases must be a list of [[cases]] tables")

    # tomllib types its values as Any, so pyright can't follow the checks above.
    return cases  # pyright: ignore[reportUnknownVariableType]


def _string(case: dict[str, object], key: str) -> str:
    if key not in case:
        raise RecordError(f"{CORPUS}: every case needs a {key}")

    value = case[key]
    if not isinstance(value, str):
        raise RecordError(f"{CORPUS}: {key} must be a string, got {value!r}")

    return value


def _file_name(name: str) -> str:
    if Path(name).name != name or name in ("", ".", ".."):
        raise RecordError(f"{CORPUS}: {name!r} must be a plain file name")

    return name


async def take_request(
    frames: Frames,
    *,
    config: SatelliteConfig,
    detector: DetectorPort,
    capture: Capture,
    chimes: ChimesPort,
) -> list[np.ndarray] | None:
    """Waits for the wake word, then returns the frames up to the end of the request."""
    capture.clear()
    detector.reset()
    silence = np.zeros(FRAME_SAMPLES, dtype=np.int16)
    for _ in range(LEAD_IN_SAMPLES // FRAME_SAMPLES):
        detector.score(silence)

    async for frame in frames:
        capture.remember(frame)
        if detector.score(frame) >= config.wake.threshold:
            break
    else:
        return None

    chimes.play("listening")
    taken = capture.pre_roll(WAKE_PRE_ROLL)
    capture.begin()

    return await _until_end(frames, capture, taken)


async def take_answer(
    frames: Frames, *, config: SatelliteConfig, capture: Capture, chimes: ChimesPort
) -> list[np.ndarray] | None:
    """Chimes, opens the follow-up window and returns the frames of what is said in it."""
    capture.clear()
    # A question_s of 0 turns the window off, but a confirmation is always answered in one.
    seconds = config.follow_up.question_s or FollowUpConfig().question_s
    capture.open_window(seconds, chimes.play("listening") + config.audio.playback_tail_s)

    async for frame in frames:
        capture.remember(frame)
        status = capture.listen(frame)
        if status is Status.NO_SPEECH:
            return None

        if capture.speaking:
            taken = capture.pre_roll(WINDOW_PRE_ROLL)

            return taken if status is Status.END else await _until_end(frames, capture, taken)

    return None


async def _until_end(
    frames: Frames, capture: Capture, taken: list[np.ndarray]
) -> list[np.ndarray] | None:
    async for frame in frames:
        taken.append(frame)
        match capture.feed(frame):
            case Status.END:
                return taken
            case Status.NO_SPEECH:
                return None
            case Status.LISTENING:
                pass

    return None


def write_wav(path: Path, samples: np.ndarray) -> None:
    """Writes a 16 kHz mono 16-bit WAV, so a file that exists is a whole one."""
    partial = path.with_name(f".{path.name}.part")

    try:
        with partial.open("wb") as file, wave.open(file, "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(SAMPLE_RATE)
            wav.writeframes(samples.astype("<i2").tobytes())

        partial.replace(path)
    except OSError as error:
        partial.unlink(missing_ok=True)
        raise RecordError(f"Could not write {path}: {error}") from error


Verdict = Literal["keep", "skip", "quit"]


async def record_all(
    prompts: list[Prompt],
    *,
    record: Recorder,
    play: Player,
    ask: Asker,
    write: Callable[[Path, np.ndarray], None] = write_wav,
) -> int:
    """Records each prompt until it is kept, skipped or the user quits. Returns the kept count."""
    kept = 0

    for number, prompt in enumerate(prompts, 1):
        if prompt.after_wake:
            say(f"[{number}/{len(prompts)}] Say the wake word, then: {prompt.text}")
        else:
            say(f"[{number}/{len(prompts)}] After the chime, say: {prompt.text}")

        verdict, samples = await _take(prompt, record, play, ask)
        if verdict == "quit":
            break

        if verdict == "keep" and samples is not None:
            write(prompt.path, samples)
            kept += 1

    return kept


async def _take(
    prompt: Prompt, record: Recorder, play: Player, ask: Asker
) -> tuple[Verdict, np.ndarray | None]:
    while True:
        samples = await record(prompt)
        if samples is None:
            say("Heard nothing, trying again.")

            continue

        say(f"Heard {len(samples) / SAMPLE_RATE:.1f} s")
        while True:
            match await ask(CHOICES):
                case "":
                    return "keep", samples
                case "r":
                    break
                case "p":
                    await play(samples)
                case "s":
                    return "skip", None
                case "q" | None:
                    return "quit", None
                case _:
                    pass


async def read_line(prompt: str) -> str | None:
    """Reads a line from the terminal without blocking, so Ctrl+C works. None at end of input."""
    loop = asyncio.get_running_loop()
    ready = asyncio.Event()
    descriptor = sys.stdin.fileno()

    # An Enter pressed during the take must not keep it.
    termios.tcflush(descriptor, termios.TCIFLUSH)
    print(prompt, end="", flush=True)
    loop.add_reader(descriptor, ready.set)
    try:
        await ready.wait()
    finally:
        loop.remove_reader(descriptor)

    line = sys.stdin.readline()

    return line.strip().lower() if line else None


async def run(args: argparse.Namespace) -> None:
    prompts = missing_prompts(args.directory)
    if not prompts:
        say(f"Nothing to record: every WAV in {args.directory / CORPUS} exists")

        return

    if not sys.stdin.isatty():
        raise RecordError("record asks about each take, so it needs a terminal")

    config = resolve_config(args)
    audio = config.audio
    detector, _ = build_detector(config, args.cache_dir)
    capture = Capture(build_endpointer(config, args.cache_dir))
    await check_devices(audio.capture_device, audio.playback_device)
    chimes = Chimes(audio.playback_device, enabled=audio.chimes)

    async def record(prompt: Prompt) -> np.ndarray | None:
        # A new microphone each take, so what was said while reading is never scored.
        async with Microphone(audio.capture_device) as microphone:
            frames = microphone.frames()
            if prompt.after_wake:
                taken = await take_request(
                    frames, config=config, detector=detector, capture=capture, chimes=chimes
                )
            else:
                taken = await take_answer(frames, config=config, capture=capture, chimes=chimes)

        return np.concatenate(taken) if taken else None

    async def play(samples: np.ndarray) -> None:
        async with Speaker(SAMPLE_RATE, audio.playback_device) as speaker:
            await speaker.write(samples.tobytes())
            await speaker.finish()

    try:
        kept = await record_all(prompts, record=record, play=play, ask=read_line)
    finally:
        await chimes.close()

    say(f"Recorded {kept}, {len(prompts) - kept} still missing")
