"""Voice activity: Silero probabilities and an endpointer that decides when an utterance is over."""

from enum import Enum
from pathlib import Path
from typing import Protocol

import numpy as np

from lares_satellite.audio import SAMPLE_RATE
from lares_satellite.onnx import load_session, run

WINDOW = 512
CONTEXT = 64
STATE_SHAPE = (2, 1, 128)
HYSTERESIS = 0.15
MIN_SPEECH_S = 0.15
# The rest of the wake word can last this long after the detection.
WAKE_TAIL_S = 0.45


class SileroVad:
    """Gives one speech probability per full 512-sample window of 16 kHz int16 audio."""

    def __init__(self, model_path: Path) -> None:
        self._session = load_session(model_path)
        self.reset()

    def reset(self) -> None:
        self._pending = np.empty(0, dtype=np.float32)
        self._context = np.zeros(CONTEXT, dtype=np.float32)
        self._state = np.zeros(STATE_SHAPE, dtype=np.float32)

    def probabilities(self, samples: np.ndarray) -> list[float]:
        self._pending = np.concatenate([self._pending, samples.astype(np.float32) / 32768])
        probabilities: list[float] = []

        while len(self._pending) >= WINDOW:
            window, self._pending = self._pending[:WINDOW], self._pending[WINDOW:]
            inputs = {
                "input": np.concatenate([self._context, window])[None],
                "state": self._state,
                "sr": np.array(SAMPLE_RATE, dtype=np.int64),
            }
            probability, self._state = run(self._session, inputs)
            self._context = window[-CONTEXT:]
            probabilities.append(float(probability.reshape(-1)[0]))

        return probabilities


class Vad(Protocol):
    def probabilities(self, samples: np.ndarray) -> list[float]: ...

    def reset(self) -> None: ...


class Status(Enum):
    LISTENING = "listening"
    END = "end"
    NO_SPEECH = "no speech"


class Endpointer:
    """Ends an utterance after `silence_s` of silence, or `max_s` after `reset`."""

    def __init__(
        self,
        vad: Vad,
        *,
        threshold: float = 0.5,
        silence_s: float = 0.5,
        start_timeout_s: float = 5.0,
        max_s: float = 15.0,
    ) -> None:
        self._vad = vad
        self._threshold = threshold
        self._silence = silence_s * SAMPLE_RATE
        self._default_start_timeout = start_timeout_s * SAMPLE_RATE
        self._max = max_s * SAMPLE_RATE
        self.reset()

    @property
    def speaking(self) -> bool:
        """Whether speech has started since the last `reset`."""
        return self._speaking

    @property
    def since_onset(self) -> int:
        """Samples since the first speech, or since the last one that was too short to count."""
        return self._elapsed - self._onset

    def reset(self, start_timeout_s: float | None = None, *, after_wake: bool = False) -> None:
        """Starts over. `start_timeout_s` replaces the start timeout until the next `reset`.

        It also extends `max_s`, so waiting doesn't shorten a late utterance. With `after_wake`,
        speech that ends within `WAKE_TAIL_S` is ignored.
        """
        self._vad.reset()
        self._start_timeout = (
            self._default_start_timeout
            if start_timeout_s is None
            else start_timeout_s * SAMPLE_RATE
        )
        self._limit = self._max + (start_timeout_s or 0.0) * SAMPLE_RATE
        self._tail = WAKE_TAIL_S * SAMPLE_RATE if after_wake else 0
        self._elapsed = 0
        self._active = False
        self._run = 0
        self._onset = 0
        self._quiet = 0
        self._speaking = False

    def feed(self, frame: np.ndarray) -> Status:
        for probability in self._vad.probabilities(frame):
            status = self._step(probability)
            if status is not Status.LISTENING:
                return status

        return Status.LISTENING

    def _step(self, probability: float) -> Status:
        self._elapsed += WINDOW

        if self._active:
            self._active = probability >= self._threshold - HYSTERESIS
        else:
            self._active = probability >= self._threshold

        if self._active:
            if self._run == 0 and not self._speaking:
                self._onset = self._elapsed - WINDOW
            self._run += WINDOW
            self._quiet = 0
            self._speaking = self._speaking or (
                self._run >= MIN_SPEECH_S * SAMPLE_RATE and self._elapsed > self._tail
            )
        else:
            self._run = 0
            self._quiet += WINDOW

        if self._speaking:
            if self._quiet >= self._silence or self._elapsed >= self._limit:
                return Status.END
        elif self._elapsed >= self._start_timeout:
            return Status.NO_SPEECH

        return Status.LISTENING
