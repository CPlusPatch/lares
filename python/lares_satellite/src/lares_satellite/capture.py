"""The microphone side of the endpoint: pre-roll, the endpointer and a window's deaf period."""

import math
from collections import deque

import numpy as np

from lares_satellite.audio import FRAME_S, FRAME_SAMPLES
from lares_satellite.vad import WAKE_TAIL_S, Endpointer, Status

# Frames sent from before the onset of speech, give or take one.
PRE_ROLL = 3
# Speech that runs on from the wake word counts one frame after the tail at the latest.
RING_FRAMES = math.ceil(WAKE_TAIL_S / FRAME_S) + 1 + PRE_ROLL


class Capture:
    """Keeps the last frames, and holds audio back until speech starts in an utterance or window."""

    def __init__(self, endpointer: Endpointer) -> None:
        self._endpointer = endpointer
        self._ring = deque[np.ndarray](maxlen=RING_FRAMES)
        self._deaf = 0
        self._sending = False
        self._due: list[np.ndarray] = []

    @property
    def speaking(self) -> bool:
        return self._endpointer.speaking

    def remember(self, frame: np.ndarray) -> None:
        self._ring.append(frame)

    def clear(self) -> None:
        self._ring.clear()

    def begin(self) -> int:
        """Starts an utterance after the wake word. Returns the frames of the wake it can send."""
        self._endpointer.reset(after_wake=True)
        self._sending = False
        self._due = []

        return min(PRE_ROLL, len(self._ring))

    def open_window(self, seconds: float, deaf_s: float) -> None:
        """Starts a window that waits `seconds` for speech, after ignoring `deaf_s` of audio."""
        self._endpointer.reset(seconds)
        self._ring.clear()
        self._deaf = math.ceil(deaf_s / FRAME_S)
        self._sending = False
        self._due = []

    def feed(self, frame: np.ndarray) -> Status:
        """Feeds a remembered frame of an utterance. `due` has the frames to send for it."""
        status = self._endpointer.feed(frame)
        self._release(frame)

        return status

    def listen(self, frame: np.ndarray) -> Status:
        """Feeds a remembered frame of a window, unless it falls in the deaf period."""
        if self._deaf > 0:
            self._deaf -= 1
            self._ring.clear()
            self._due = []

            return Status.LISTENING

        return self.feed(frame)

    def due(self) -> list[np.ndarray]:
        """The frames to send after the last `feed` or `listen`."""
        return self._due

    def _release(self, frame: np.ndarray) -> None:
        if self._sending:
            self._due = [frame]
        elif self._endpointer.speaking:
            self._sending = True
            count = math.ceil(self._endpointer.since_onset / FRAME_SAMPLES) + PRE_ROLL
            self._due = list(self._ring)[-count:]
        else:
            self._due = []
