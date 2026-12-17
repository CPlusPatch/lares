"""What the endpoint needs from the connection, the speaker, chimes, volume, media and detector."""

from typing import Protocol

import numpy as np

from lares_satellite.chimes import Chime
from lares_satellite.protocol import EndpointMessage, VolumeChange


class CorePort(Protocol):
    @property
    def connected(self) -> bool: ...

    def send(self, message: EndpointMessage) -> None: ...

    def send_audio(self, pcm: bytes) -> None: ...


class PlayerPort(Protocol):
    @property
    def busy(self) -> bool: ...

    def start(self, rate: int) -> None: ...

    def write(self, pcm: bytes) -> None: ...

    def stop(self) -> None: ...

    def abort(self) -> None: ...


class ChimesPort(Protocol):
    def play(self, chime: Chime) -> float:
        """Returns how many seconds the chime lasts."""
        ...


class VolumePort(Protocol):
    def step(self, change: VolumeChange) -> None: ...


class MediaPort(Protocol):
    def quiet(self) -> None: ...

    def restore(self) -> None: ...


class DetectorPort(Protocol):
    def score(self, frame: np.ndarray) -> float: ...

    def reset(self) -> None: ...
