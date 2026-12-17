"""The `listen` command: shows wake word scores, live from the microphone or from recordings."""

import argparse
import wave
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Literal, Protocol

import numpy as np

from lares_satellite.audio import FRAME_S, FRAME_SAMPLES, SAMPLE_RATE, Microphone, check_devices
from lares_satellite.setup import build_detector, build_endpointer, resolve_config
from lares_satellite.vad import Endpointer, Status

NEAR_FLOOR = 0.1
LEAD_IN_SAMPLES = 2 * SAMPLE_RATE
TRAIL_SAMPLES = SAMPLE_RATE // 2


class WavError(Exception):
    pass


class Scorer(Protocol):
    def score(self, frame: np.ndarray) -> float: ...

    def reset(self) -> None: ...


@dataclass(frozen=True)
class Event:
    kind: Literal["wake", "near", "heard", "no speech"]
    value: float = 0.0

    def __str__(self) -> str:
        match self.kind:
            case "wake" | "near":
                return f"{self.kind}  {self.value:.2f}"
            case "heard":
                return f"heard {self.value:.1f} s"
            case "no speech":
                return "no speech"


class Listener:
    """Turns frames into events: a wake word, a near miss, then what was said after a wake."""

    def __init__(self, detector: Scorer, endpointer: Endpointer, threshold: float) -> None:
        self._detector = detector
        self._endpointer = endpointer
        self._threshold = threshold
        self._peak = 0.0
        self._awake = False
        self._frames_since_wake = 0

    def feed(self, frame: np.ndarray) -> Event | None:
        if self._awake:
            return self._after_wake(frame)

        score = self._detector.score(frame)
        if score >= self._threshold:
            self._peak = 0.0
            self._awake = True
            self._frames_since_wake = 0
            self._endpointer.reset(after_wake=True)

            return Event("wake", score)

        if score >= NEAR_FLOOR:
            self._peak = max(self._peak, score)

            return None

        peak, self._peak = self._peak, 0.0

        return Event("near", peak) if peak else None

    def _after_wake(self, frame: np.ndarray) -> Event | None:
        self._frames_since_wake += 1
        status = self._endpointer.feed(frame)
        if status is Status.LISTENING:
            return None

        self._awake = False
        self._detector.reset()
        self._endpointer.reset()
        if status is Status.NO_SPEECH:
            return Event("no speech")

        return Event("heard", self._frames_since_wake * FRAME_S)


def read_wav(path: Path) -> np.ndarray:
    """Reads a 16 kHz mono 16-bit WAV file as int16 samples."""
    try:
        with wave.open(str(path), "rb") as wav:
            rate, channels, width = wav.getframerate(), wav.getnchannels(), wav.getsampwidth()
            if (rate, channels, width) != (SAMPLE_RATE, 1, 2):
                raise WavError(
                    f"{path} must be 16 kHz mono 16-bit, not {rate} Hz, {channels} channel(s), "
                    f"{width * 8}-bit"
                )

            data = wav.readframes(wav.getnframes())
    except (OSError, EOFError, wave.Error) as error:
        raise WavError(f"Could not read {path} as a WAV file: {error}") from error

    return np.frombuffer(data, dtype="<i2")


def peak_score(detector: Scorer, samples: np.ndarray) -> float:
    """Scores a recording with silence around it, because the detector needs 16 frames first."""
    detector.reset()
    padded = np.concatenate(
        [
            np.zeros(LEAD_IN_SAMPLES, dtype=np.int16),
            samples,
            np.zeros(TRAIL_SAMPLES, dtype=np.int16),
        ]
    )
    count = len(padded) // FRAME_SAMPLES

    return max(
        detector.score(padded[i * FRAME_SAMPLES : (i + 1) * FRAME_SAMPLES]) for i in range(count)
    )


def say(text: str) -> None:
    print(text, flush=True)


async def run(args: argparse.Namespace) -> None:
    config = resolve_config(args)
    recordings = [(path, read_wav(path)) for path in args.files]
    detector, head_name = build_detector(config, args.cache_dir)
    threshold = config.wake.threshold

    if recordings:
        say_scores(detector, recordings, threshold)

        return

    endpointer = build_endpointer(config, args.cache_dir)
    device = config.audio.capture_device
    await check_devices(device)

    say(f"Listening on {device or 'the default source'} for {head_name} at {threshold:g}")
    listener = Listener(detector, endpointer, threshold)

    async with Microphone(device) as microphone:
        async for frame in microphone.frames():
            if event := listener.feed(frame):
                say(f"{datetime.now():%H:%M:%S}  {event}")


def say_scores(
    detector: Scorer, recordings: list[tuple[Path, np.ndarray]], threshold: float
) -> None:
    woken = 0

    for path, samples in recordings:
        peak = peak_score(detector, samples)
        woken += peak >= threshold
        say(f"{peak:.2f}  {'yes' if peak >= threshold else 'no '}  {path}")

    say(f"{woken} of {len(recordings)} would wake at {threshold:g}")
