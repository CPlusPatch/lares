"""The desktop endpoint's conversation logic. It does no I/O, and counts time in 80 ms frames."""

import logging
from enum import Enum
from typing import Literal

import numpy as np

from lares_satellite.audio import FRAME_S
from lares_satellite.capture import Capture
from lares_satellite.chimes import Chime
from lares_satellite.config import SatelliteConfig
from lares_satellite.follow_up import Over, Window, next_step
from lares_satellite.ports import (
    ChimesPort,
    CorePort,
    DetectorPort,
    MediaPort,
    PlayerPort,
    VolumePort,
)
from lares_satellite.protocol import (
    AudioStart,
    AudioStop,
    Cancel,
    ConfirmationRequest,
    CoreMessage,
    ErrorCode,
    ErrorMessage,
    ReplyDelta,
    Transcript,
    TurnState,
    TurnStateName,
    UtteranceEnd,
    Volume,
    Wake,
)
from lares_satellite.turn import Turn
from lares_satellite.vad import Endpointer, Status

log = logging.getLogger(__name__)

FRAME_MS = round(FRAME_S * 1000)
WORKING_FRAMES = round(3.0 / FRAME_S)

Source = Literal["wake_word", "window"]


class Mode(Enum):
    IDLE = "idle"
    CAPTURE = "capture"
    WINDOW = "window"


class Endpoint:
    """Implements `client.Handler`, and takes microphone frames and the player's `drained`."""

    def __init__(
        self,
        config: SatelliteConfig,
        *,
        core: CorePort,
        player: PlayerPort,
        chimes: ChimesPort,
        volume: VolumePort,
        media: MediaPort,
        detector: DetectorPort,
        endpointer: Endpointer,
    ) -> None:
        self._config = config
        self._core = core
        self._player = player
        self._chimes = chimes
        self._volume = volume
        self._media = media
        self._detector = detector
        self._capture = Capture(endpointer)
        self._forget()

    def connected(self) -> None:
        self._forget()

    def disconnected(self) -> None:
        self._player.abort()
        if self._open:
            self._chimes.play("error")
            self._media.restore()
            log.info("Conversation over")

        self._forget()

    def frame(self, samples: np.ndarray) -> None:
        # After a wake word the rest is the request. Without one, the wake word starts over.
        self._capture.remember(samples)
        if self._mode is not Mode.CAPTURE or self._source == "window":
            score = self._detector.score(samples)
            if score >= self._config.wake.threshold:
                self._wake_word(score)

                return

        match self._mode:
            case Mode.IDLE:
                self._count_waiting()
            case Mode.CAPTURE:
                self._capture_frame(samples)
            case Mode.WINDOW:
                self._window_frame(samples)

    def drained(self) -> None:
        self._settle()

    def message(self, message: CoreMessage) -> None:
        match message:
            case TurnState():
                self._turn_state(message)
            case ReplyDelta() if self._ours(message.turn_id):
                assert self._turn is not None
                self._turn.reply += message.text
            case Transcript() if self._ours(message.turn_id):
                self._transcript(message)
            case ConfirmationRequest() if self._ours(message.turn_id):
                assert self._turn is not None
                self._turn.question = "asked"
                log.info("Asked: %s", message.question)
            case ErrorMessage():
                self._error(message)
            case AudioStart() if self._ours(message.turn_id):
                self._audio_start(message)
            case AudioStop() if self._ours(message.turn_id):
                self._audio_stop()
            case Volume() if self._ours(message.turn_id):
                assert self._turn is not None
                self._turn.changed_volume = True
                log.info("Volume %s", message.change)
                self._volume.step(message.change)

    def audio(self, pcm: bytes) -> None:
        if self._streaming:
            self._player.write(pcm)

    def _forget(self) -> None:
        self._mode = Mode.IDLE
        self._open = False
        self._turn: Turn | None = None
        self._expecting_turn = False
        self._source: Source = "wake_word"
        self._capturing: str | None = None
        self._streaming = False
        self._go_idle()

    def _go_idle(self) -> None:
        self._mode = Mode.IDLE
        self._capturing = None
        self._waited = 0
        self._capture.clear()
        self._detector.reset()

    def _count_waiting(self) -> None:
        """Chimes every few silent seconds while the core works, so it doesn't seem to hang."""
        asking = self._turn is not None and self._turn.state is TurnStateName.CONFIRMING
        if not self._open or self._player.busy or asking:
            self._waited = 0

            return

        self._waited += 1
        if self._waited == WORKING_FRAMES:
            self._waited = 0
            self._chimes.play("working")

    def _ours(self, turn_id: str) -> bool:
        return self._turn is not None and self._turn.id == turn_id

    def _wake_word(self, score: float) -> None:
        if not self._core.connected:
            self._chimes.play("error")
            self._detector.reset()

            return

        log.info("Heard the wake word (%.2f)", score)
        self._player.abort()
        self._streaming = False
        if not self._open:
            self._open = True
            self._media.quiet()

        self._chimes.play("listening")
        self._start_utterance("wake_word", self._capture.begin())

    def _start_utterance(self, source: Source, pre_roll_frames: int) -> None:
        word = self._config.wake.phrase if source == "wake_word" else None
        self._core.send(Wake(pre_roll_frames * FRAME_MS, wake_word=word))

        self._mode = Mode.CAPTURE
        self._source = source
        self._capturing = None

        # A wake during `confirming` answers the question, so the turn stays and needs no window.
        if self._turn is not None and self._turn.state is TurnStateName.CONFIRMING:
            self._turn.question = "windowed"
        else:
            self._turn = None
            self._expecting_turn = True

    def _capture_frame(self, samples: np.ndarray) -> None:
        status = self._capture.feed(samples)
        self._send_due()

        match status:
            case Status.END:
                self._end_utterance()
            case Status.NO_SPEECH:
                self._no_speech()
            case Status.LISTENING:
                pass

    def _send_due(self) -> None:
        for frame in self._capture.due():
            self._core.send_audio(frame.tobytes())

    def _end_utterance(self) -> None:
        self._core.send(UtteranceEnd())
        self._go_idle()
        self._settle()

    def _no_speech(self) -> None:
        if self._capturing is None:
            self._end_utterance()

            return

        self._core.send(Cancel(self._capturing))
        self._finish("idle")

    def _window_frame(self, samples: np.ndarray) -> None:
        status = self._capture.listen(samples)

        if status is Status.NO_SPEECH:
            self._window_closed()
        elif self._capture.speaking:
            self._start_utterance("window", len(self._capture.due()))
            self._send_due()
            if status is Status.END:
                self._end_utterance()

    def _window_closed(self) -> None:
        self._go_idle()
        if self._turn is not None and self._turn.state is TurnStateName.CONFIRMING:
            # The core still waits for an answer, so the conversation goes on.
            self._chimes.play("idle")

        self._settle()

    def _open_window(self, window: Window) -> None:
        deaf_s = 0.0
        if window.chime:
            deaf_s = self._chimes.play("listening") + self._config.audio.playback_tail_s

        self._mode = Mode.WINDOW
        self._capture.open_window(window.seconds, deaf_s)

    def _turn_state(self, message: TurnState) -> None:
        turn = self._turn

        if turn is None or turn.id != message.turn_id:
            # Other turns are ones this endpoint has moved on from, like the one a wake cancelled.
            if message.state is TurnStateName.LISTENING and (
                self._expecting_turn or self._mode is Mode.CAPTURE
            ):
                self._adopt(message.turn_id)
            elif message.state is TurnStateName.CONFIRMING and self._expecting_turn:
                # The core was already asking when the wake arrived, so it keeps that turn.
                self._adopt(message.turn_id, message.state)

            return

        turn.state = message.state
        turn.ends_conversation = message.ends_conversation
        match message.state:
            case TurnStateName.CANCELLED:
                self._player.abort()
                self._streaming = False
            case TurnStateName.DONE | TurnStateName.FAILED:
                self._end_stream()
                if turn.reply.strip() and message.state is TurnStateName.DONE:
                    log.info("Replied: %s", turn.reply.strip())

        if (
            self._mode is Mode.CAPTURE
            and self._capturing == turn.id
            and message.state is not TurnStateName.LISTENING
        ):
            self._go_idle()

        self._settle()

    def _adopt(self, turn_id: str, state: TurnStateName = TurnStateName.LISTENING) -> None:
        self._turn = Turn(turn_id, state, from_wake_word=self._source == "wake_word")
        self._expecting_turn = False
        if self._mode is Mode.CAPTURE and state is TurnStateName.LISTENING:
            self._capturing = turn_id

    def _transcript(self, message: Transcript) -> None:
        assert self._turn is not None
        self._turn.transcript = message.text
        if message.text.strip():
            log.info("Heard: %s", message.text)
        else:
            log.info("Heard nothing")

        self._settle()

    def _error(self, message: ErrorMessage) -> None:
        log.warning("The core reported %s: %s", message.code, message.message)
        turn = self._turn

        if (
            message.code is ErrorCode.SPEECH_UNAVAILABLE
            and turn is not None
            and turn.id == message.turn_id
            and not turn.spoke
            and not turn.chimed_error
        ):
            turn.chimed_error = True
            self._chimes.play("error")

    def _audio_start(self, message: AudioStart) -> None:
        if self._mode is Mode.CAPTURE:
            return

        if self._mode is Mode.WINDOW:
            self._go_idle()

        assert self._turn is not None
        self._turn.spoke = True
        self._streaming = True
        self._player.start(message.rate)

    def _audio_stop(self) -> None:
        assert self._turn is not None
        if self._turn.question == "asked":
            self._turn.question = "spoken"

        self._end_stream()
        self._settle()

    def _end_stream(self) -> None:
        if self._streaming:
            self._player.stop()
            self._streaming = False

    def _settle(self) -> None:
        turn = self._turn
        if turn is None or self._mode is not Mode.IDLE or self._player.busy:
            return

        match next_step(turn, self._config.follow_up):
            case Window() as window:
                turn.mark_windowed()
                self._open_window(window)
            case Over() as over:
                self._finish(over.chime)

    def _finish(self, chime: Chime | None) -> None:
        self._go_idle()
        self._turn = None
        self._expecting_turn = False
        if not self._open:
            return

        self._open = False
        if chime:
            self._chimes.play(chime)

        self._media.restore()
        log.info("Conversation over")
