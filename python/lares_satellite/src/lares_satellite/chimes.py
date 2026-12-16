"""Short, soft sounds that tell the user what the assistant is doing.

Their notes are marimba-like (a sine and two weak, faster-decaying partials), and a second note
starts while the first still rings. They are generated, so there are no files.
"""

import asyncio
import logging
from dataclasses import dataclass
from functools import cache
from typing import Literal

import numpy as np

from lares_satellite.audio import AudioError, Speaker

log = logging.getLogger(__name__)

CHIME_RATE = 48_000
ATTACK_S = 0.01
RELEASE_S = 0.06

Chime = Literal["listening", "idle", "working", "error"]


@dataclass(frozen=True)
class Note:
    start_s: float
    hz: float
    decay_s: float


@dataclass(frozen=True)
class Voice:
    notes: tuple[Note, ...]
    length_s: float
    peak_db: float
    # (multiple of the fundamental, level, decay relative to the fundamental's)
    partials: tuple[tuple[float, float, float], ...]


SOFT_PARTIALS = ((1.0, 1.0, 1.0), (2.0, 0.3, 0.45), (3.0, 0.07, 0.25))
# 2nd partial is strong so the low notes carry on small speakers.
LOW_PARTIALS = ((1.0, 1.0, 1.0), (2.0, 0.8, 0.7), (3.0, 0.15, 0.3))

VOICES: dict[Chime, Voice] = {
    # G4 up a fourth to C5.
    "listening": Voice(
        (Note(0.0, 392.0, 0.10), Note(0.11, 523.25, 0.11)), 0.36, -20, SOFT_PARTIALS
    ),
    # D5 down a fifth to G4.
    "idle": Voice((Note(0.0, 587.33, 0.08), Note(0.10, 392.0, 0.10)), 0.34, -24, SOFT_PARTIALS),
    # One quiet G4, since it repeats.
    "working": Voice((Note(0.0, 392.0, 0.08),), 0.25, -30, SOFT_PARTIALS),
    # C4 down a minor third to A3.
    "error": Voice((Note(0.0, 261.63, 0.12), Note(0.14, 220.0, 0.16)), 0.42, -20, LOW_PARTIALS),
}


def _note(voice: Voice, note: Note, t: np.ndarray) -> np.ndarray:
    age = np.maximum(t - note.start_s, 0.0)
    attack = np.where(age < ATTACK_S, 0.5 * (1 - np.cos(np.pi * age / ATTACK_S)), 1.0)
    attack = np.where(t < note.start_s, 0.0, attack)
    wave = np.zeros_like(t)
    for multiple, level, decay in voice.partials:
        wave += (
            level
            * np.sin(2 * np.pi * note.hz * multiple * age)
            * np.exp(-age / (note.decay_s * decay))
        )

    return wave * attack


@cache
def render(chime: Chime) -> bytes:
    """The chime as 16-bit mono PCM at `CHIME_RATE`."""
    voice = VOICES[chime]
    count = round(voice.length_s * CHIME_RATE)
    t = np.arange(count) / CHIME_RATE

    wave = sum((_note(voice, note, t) for note in voice.notes), np.zeros_like(t))
    release_start = voice.length_s - RELEASE_S
    fade = 0.5 * (1 + np.cos(np.pi * np.clip((t - release_start) / (t[-1] - release_start), 0, 1)))
    wave = wave * fade
    wave = wave / np.max(np.abs(wave)) * 10 ** (voice.peak_db / 20)

    return np.round(wave * 32767).astype("<i2").tobytes()


def duration_s(chime: Chime) -> float:
    return len(render(chime)) / 2 / CHIME_RATE


class Chimes:
    """Plays the chimes on the PipeWire node named `target`, or the default sink if empty."""

    def __init__(self, target: str, *, enabled: bool) -> None:
        self._target = target
        self._enabled = enabled
        self._tasks: set[asyncio.Task[None]] = set()
        self._current: asyncio.Task[None] | None = None

    def play(self, chime: Chime) -> float:
        """Cuts off a chime still playing and starts this one. Returns how long it lasts."""
        if not self._enabled:
            return 0.0

        if self._current:
            self._current.cancel()

        self._current = asyncio.create_task(self._play(chime))
        self._tasks.add(self._current)
        self._current.add_done_callback(self._tasks.discard)

        return duration_s(chime)

    async def close(self) -> None:
        for task in self._tasks:
            task.cancel()

        await asyncio.gather(*self._tasks, return_exceptions=True)

    async def _play(self, chime: Chime) -> None:
        try:
            async with Speaker(CHIME_RATE, self._target) as speaker:
                await speaker.write(render(chime))
                await speaker.finish()
        except AudioError as error:
            log.warning("Could not play the %s chime: %s", chime, error)
