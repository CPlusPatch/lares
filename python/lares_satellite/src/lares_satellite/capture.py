"""The microphone side of the endpoint: pre-roll, the endpointer and a window's deaf period."""

import math
from collections import deque

import numpy as np

from lares_satellite.audio import FRAME_S
from lares_satellite.vad import Endpointer, Status

RING_FRAMES = 5


class Capture:
    """Keeps the last frames, and runs the endpointer for an utterance or a follow-up window."""

    def __init__(self, endpointer: Endpointer) -> None:
        self._endpointer = endpointer
        self._ring = deque[np.ndarray](maxlen=RING_FRAMES)
        self._deaf = 0

    @property
    def speaking(self) -> bool:
        return self._endpointer.speaking

    def remember(self, frame: np.ndarray) -> None:
        self._ring.append(frame)

    def pre_roll(self, frames: int) -> list[np.ndarray]:
        return list(self._ring)[-frames:]

    def clear(self) -> None:
        self._ring.clear()

    def begin(self) -> None:
        """Starts an utterance after the wake word."""
        self._endpointer.reset()
        self._ring.clear()

    def open_window(self, seconds: float, deaf_s: float) -> None:
        """Starts a window that waits `seconds` for speech, after ignoring `deaf_s` of audio."""
        self._endpointer.reset(seconds)
        self._ring.clear()
        self._deaf = math.ceil(deaf_s / FRAME_S)

    def feed(self, frame: np.ndarray) -> Status:
        """Feeds a frame of an utterance."""
        return self._endpointer.feed(frame)

    def listen(self, frame: np.ndarray) -> Status:
        """Feeds a frame of a window, unless it falls in the deaf period."""
        if self._deaf > 0:
            self._deaf -= 1
            self._ring.clear()

            return Status.LISTENING

        return self._endpointer.feed(frame)
