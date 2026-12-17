"""Fake ports and a driver for scripted `Endpoint` runs. Every call lands in one ordered list."""

import json
import math
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime

import numpy as np
from test_contract import validator

from lares_satellite.audio import FRAME_S, FRAME_SAMPLES
from lares_satellite.chimes import Chime
from lares_satellite.config import (
    AudioConfig,
    FollowUpConfig,
    SatelliteConfig,
    VadConfig,
    WakeConfig,
)
from lares_satellite.endpoint import Endpoint
from lares_satellite.protocol import (
    AudioStart,
    AudioStop,
    ConfirmationRequest,
    CoreMessage,
    EndpointMessage,
    ErrorCode,
    ErrorMessage,
    ReplyDelta,
    Transcript,
    TurnState,
    TurnStateName,
    VolumeChange,
    encode,
)
from lares_satellite.vad import WINDOW, Endpointer

QUIET, SPEECH, WAKE = 0, 1, 2
CHIME_S = 0.25
TAIL_S = 0.125
# 0.25 s plus 0.125 s of deaf time is 4.7 frames, so 5 frames.
DEAF_FRAMES = 5
PHRASE = "hey jarvis"
EXPIRES = datetime(2026, 12, 16, 10, tzinfo=UTC)

Call = tuple[object, ...]


class FakeVad:
    """Gives speech for frames of kind SPEECH or WAKE, like Silero's 512-sample windows."""

    def __init__(self) -> None:
        self._pending = 0

    def probabilities(self, samples: np.ndarray) -> list[float]:
        self._pending += len(samples)
        count, self._pending = divmod(self._pending, WINDOW)

        return [0.9 if samples[0] in (SPEECH, WAKE) else 0.0] * count

    def reset(self) -> None:
        self._pending = 0


class FakeDetector:
    def __init__(self, calls: list[Call]) -> None:
        self.calls = calls
        self.scored = 0

    def score(self, frame: np.ndarray) -> float:
        self.scored += 1

        return 0.9 if frame[0] == WAKE else 0.0

    def reset(self) -> None:
        self.calls.append(("detector", "reset"))


class FakeCore:
    """Checks each message against the JSON Schema, as the core would."""

    def __init__(self, calls: list[Call]) -> None:
        self.calls = calls
        self.connected = True

    def send(self, message: EndpointMessage) -> None:
        validator("endpoint_message").validate(json.loads(encode(message)))
        self.calls.append(("send", message))

    def send_audio(self, pcm: bytes) -> None:
        self.calls.append(("send_audio", int(np.frombuffer(pcm, dtype=np.int16)[1])))


class FakePlayer:
    def __init__(self, calls: list[Call]) -> None:
        self.calls = calls
        self.busy = False

    def start(self, rate: int) -> None:
        self.busy = True
        self.calls.append(("player", "start", rate))

    def write(self, pcm: bytes) -> None:
        self.calls.append(("player", "write", pcm))

    def stop(self) -> None:
        self.calls.append(("player", "stop"))

    def abort(self) -> None:
        self.busy = False
        self.calls.append(("player", "abort"))


class FakeChimes:
    def __init__(self, calls: list[Call]) -> None:
        self.calls = calls

    def play(self, chime: Chime) -> float:
        self.calls.append(("chime", chime))

        return CHIME_S


class FakeVolume:
    def __init__(self, calls: list[Call]) -> None:
        self.calls = calls

    def step(self, change: VolumeChange) -> None:
        self.calls.append(("volume", change))


class FakeMedia:
    def __init__(self, calls: list[Call]) -> None:
        self.calls = calls

    def quiet(self) -> None:
        self.calls.append(("media", "quiet"))

    def restore(self) -> None:
        self.calls.append(("media", "restore"))


def frame(kind: int, number: int) -> np.ndarray:
    """A frame whose first sample is its kind and whose second is its number."""
    samples = np.zeros(FRAME_SAMPLES, dtype=np.int16)
    samples[0], samples[1] = kind, number

    return samples


def frames_for(seconds: float) -> int:
    """Frames that surely outlast `seconds` of waiting for speech."""
    return math.ceil(seconds / FRAME_S) + 2


def config(**follow_up: float) -> SatelliteConfig:
    return SatelliteConfig(
        audio=AudioConfig(playback_tail_s=TAIL_S),
        wake=WakeConfig(phrase=PHRASE),
        vad=VadConfig(start_timeout_s=1.0, silence_s=0.3),
        follow_up=replace(FollowUpConfig(question_s=1.0, reply_s=0.5), **follow_up),
    )


@dataclass
class Rig:
    """An endpoint with fake ports. Frames and messages are fed to it by the helpers."""

    follow_up: dict[str, float] = field(default_factory=dict)
    calls: list[Call] = field(default_factory=list)

    def __post_init__(self) -> None:
        self.core = FakeCore(self.calls)
        self.player = FakePlayer(self.calls)
        self.detector = FakeDetector(self.calls)
        self.endpoint = Endpoint(
            config(**self.follow_up),
            core=self.core,
            player=self.player,
            chimes=FakeChimes(self.calls),
            volume=FakeVolume(self.calls),
            media=FakeMedia(self.calls),
            detector=self.detector,
            endpointer=Endpointer(
                FakeVad(), silence_s=0.3, start_timeout_s=1.0, max_s=15.0, threshold=0.5
            ),
        )
        self._number = 0

    @property
    def sent(self) -> list[object]:
        return [call[1] for call in self.calls if call[0] == "send"]

    @property
    def chimes(self) -> list[object]:
        return [call[1] for call in self.calls if call[0] == "chime"]

    @property
    def volumes(self) -> list[object]:
        return [call[1] for call in self.calls if call[0] == "volume"]

    @property
    def media(self) -> list[object]:
        return [call[1] for call in self.calls if call[0] == "media"]

    @property
    def played(self) -> list[object]:
        return [call[2] for call in self.calls if call[:2] == ("player", "write")]

    @property
    def streamed(self) -> list[object]:
        """The numbers of the frames sent to the core."""
        return [call[1] for call in self.calls if call[0] == "send_audio"]

    def mark(self) -> int:
        """Returns a position in `calls`, to slice what happens next."""
        return len(self.calls)

    def feed(self, kind: int, count: int = 1) -> list[int]:
        """Feeds `count` frames and returns their numbers."""
        numbers = []
        for _ in range(count):
            self._number += 1
            numbers.append(self._number)
            self.endpoint.frame(frame(kind, self._number))

        return numbers

    def silence(self, seconds: float) -> None:
        self.feed(QUIET, frames_for(seconds))

    def wake(self, quiet_before: int = 2) -> list[int]:
        """Hears the wake word after `quiet_before` quiet frames. Returns the frames heard."""
        return [*self.feed(QUIET, quiet_before), *self.feed(WAKE)]

    def speak(self, frames: int = 8, then_quiet: int = 8) -> None:
        """Speech, then enough silence for the endpointer to end the utterance."""
        self.feed(SPEECH, frames)
        self.feed(QUIET, then_quiet)

    def say(self, *messages: CoreMessage) -> None:
        for message in messages:
            self.endpoint.message(message)

    def audio(self, pcm: bytes) -> None:
        self.endpoint.audio(pcm)

    def drain(self) -> None:
        self.player.busy = False
        self.endpoint.drained()

    def state(self, turn: str, state: TurnStateName, *, ends: bool = False) -> None:
        self.say(TurnState(turn, state, ends))

    def reply(self, turn: str, text: str, *, pcm: bytes = b"pcm", ends: bool = False) -> None:
        """The core replies aloud and finishes the turn. The player is still busy."""
        self.say(
            TurnState(turn, TurnStateName.REPLYING),
            ReplyDelta(turn, text),
            AudioStart(turn, 22050),
        )
        self.audio(pcm)
        self.say(AudioStop(turn), TurnState(turn, TurnStateName.DONE, ends))

    def ask(self, turn: str, question: str = "Delete the note?") -> None:
        """The core asks for a confirmation, and speaks the question."""
        self.say(
            TurnState(turn, TurnStateName.CONFIRMING),
            ConfirmationRequest(turn, "c1", question, EXPIRES),
            AudioStart(turn, 22050),
        )
        self.audio(b"question")
        self.say(AudioStop(turn))

    def start_conversation(self, turn: str = "t1") -> None:
        """Wakes, speaks and gets to the point where the core is thinking."""
        self.wake()
        self.state(turn, TurnStateName.LISTENING)
        self.speak()
        self.state(turn, TurnStateName.THINKING)

    def unavailable(self, turn: str) -> None:
        self.say(ErrorMessage(ErrorCode.SPEECH_UNAVAILABLE, "no speech", turn))

    def transcript(self, turn: str, text: str) -> None:
        self.say(Transcript(turn, text))
