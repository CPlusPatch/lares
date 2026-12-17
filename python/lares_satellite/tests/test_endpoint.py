"""Waking, capturing, interrupting and disconnecting."""

import pytest
from endpoint_kit import EXPIRES, PHRASE, QUIET, SPEECH, Rig

from lares_satellite.protocol import (
    AudioStart,
    AudioStop,
    Cancel,
    ConfirmationRequest,
    CoreMessage,
    ReplyDelta,
    Transcript,
    TurnStateName,
    UtteranceEnd,
    Wake,
)

LISTENING, THINKING, CANCELLED = (
    TurnStateName.LISTENING,
    TurnStateName.THINKING,
    TurnStateName.CANCELLED,
)


def test_wake_aborts_playback_quiets_media_and_sends_no_audio_yet() -> None:
    rig = Rig()
    start = rig.mark()

    heard = rig.wake(quiet_before=4)

    calls = [call for call in rig.calls[start:] if call[0] != "detector"]
    assert calls == [
        ("player", "abort"),
        ("media", "quiet"),
        ("chime", "listening"),
        ("send", Wake(240, wake_word=PHRASE)),
    ]
    assert heard


def test_wake_with_less_than_three_frames_sends_what_there_is() -> None:
    rig = Rig()

    rig.wake(quiet_before=1)

    assert rig.sent == [Wake(160, wake_word=PHRASE)]


def test_a_tail_running_into_speech_sends_everything_from_the_pre_roll_and_is_not_scored() -> None:
    rig = Rig()
    heard = rig.wake()
    scored = rig.detector.scored

    assert rig.streamed == []
    numbers = rig.feed(SPEECH, 8)

    assert rig.streamed == [*heard, *numbers]
    assert rig.detector.scored == scored


def test_a_pause_after_the_tail_sends_only_the_pre_roll_before_the_speech() -> None:
    rig = Rig()
    rig.wake()
    rig.feed(SPEECH, 5)
    quiet = rig.feed(QUIET, 3)
    speech = rig.feed(SPEECH, 4)

    # Two frames of speech and the three before them, then each frame as it comes.
    assert rig.streamed == [*quiet, *speech]

    rig.feed(QUIET, 8)

    assert rig.sent == [Wake(240, wake_word=PHRASE), UtteranceEnd()]


def test_a_wake_followed_only_by_its_tail_sends_no_audio_and_ends_as_no_speech() -> None:
    rig = Rig()
    rig.wake()

    rig.feed(SPEECH, 4)
    rig.silence(1.0)

    assert rig.sent == [Wake(240, wake_word=PHRASE), UtteranceEnd()]
    assert rig.streamed == []


def test_wake_without_a_connection_plays_the_error_chime_and_stays_idle() -> None:
    rig = Rig()
    rig.core.connected = False

    rig.wake()
    scored = rig.detector.scored
    rig.feed(QUIET)

    assert rig.chimes == ["error"]
    assert rig.calls[-2:] == [("chime", "error"), ("detector", "reset")]
    assert rig.sent == [] and rig.media == []
    assert rig.detector.scored == scored + 1


def test_the_utterance_ends_when_the_endpointer_hears_silence_and_media_stays_quiet() -> None:
    rig = Rig()

    rig.start_conversation()

    assert rig.sent == [Wake(240, wake_word=PHRASE), UtteranceEnd()]
    assert rig.media == ["quiet"]
    assert rig.chimes == ["listening"]


def test_no_speech_after_the_wake_cancels_the_listening_turn_and_ends_the_conversation() -> None:
    rig = Rig()
    rig.wake()
    rig.state("t1", LISTENING)

    rig.silence(1.0)
    sent = len(rig.streamed)
    rig.feed(SPEECH, 3)

    assert rig.sent == [Wake(240, wake_word=PHRASE), Cancel("t1")]
    assert rig.chimes == ["listening", "idle"]
    assert rig.media == ["quiet", "restore"]
    assert len(rig.streamed) == sent


def test_no_speech_before_the_turn_is_listening_ends_the_utterance_instead() -> None:
    rig = Rig()
    rig.wake()

    rig.silence(1.0)

    assert rig.sent == [Wake(240, wake_word=PHRASE), UtteranceEnd()]
    assert rig.media == ["quiet"]


def test_a_wake_during_confirmation_answers_it_without_a_new_turn() -> None:
    rig = Rig()
    rig.start_conversation()
    rig.ask("t1")

    rig.wake()
    rig.silence(1.0)

    assert rig.sent == [
        Wake(240, wake_word=PHRASE),
        UtteranceEnd(),
        Wake(240, wake_word=PHRASE),
        UtteranceEnd(),
    ]
    assert rig.media == ["quiet"]
    assert rig.chimes == ["listening", "listening"]


def test_capture_stops_sending_when_its_own_turn_leaves_listening() -> None:
    rig = Rig()
    rig.wake()
    rig.state("t1", LISTENING)
    rig.feed(SPEECH, 2)

    rig.state("t1", THINKING)
    sent = len(rig.streamed)
    scored = rig.detector.scored
    rig.feed(SPEECH, 3)

    assert rig.sent == [Wake(240, wake_word=PHRASE)]
    assert len(rig.streamed) == sent
    assert rig.detector.scored == scored + 3


def test_interrupting_a_thinking_turn_keeps_one_conversation() -> None:
    rig = Rig()
    rig.start_conversation("t1")

    rig.wake()
    rig.state("t1", CANCELLED)
    rig.state("t2", LISTENING)
    rig.speak()

    assert rig.sent == [Wake(240, wake_word=PHRASE), UtteranceEnd()] * 2
    assert rig.media == ["quiet"]
    assert rig.chimes == ["listening", "listening"]


def test_cancelled_old_turn_after_the_capture_does_not_end_the_conversation() -> None:
    rig = Rig()
    rig.start_conversation("t1")
    rig.wake()
    rig.state("t2", LISTENING)
    rig.speak()

    rig.state("t1", CANCELLED)

    assert rig.media == ["quiet"]
    assert "idle" not in rig.chimes


def test_interrupting_a_reply_drops_late_audio_of_the_old_turn() -> None:
    rig = Rig()
    rig.start_conversation("t1")
    rig.say(AudioStart("t1", 22050))
    rig.audio(b"one")

    rig.wake()
    rig.audio(b"in flight")
    rig.say(AudioStart("t1", 22050))
    rig.audio(b"another stream")
    rig.state("t1", CANCELLED)
    rig.state("t2", LISTENING)
    rig.speak()
    rig.audio(b"late")
    rig.say(AudioStart("t1", 22050))
    rig.audio(b"later")
    rig.say(AudioStart("t2", 16000))
    rig.audio(b"new")

    assert rig.played == [b"one", b"new"]
    assert [call for call in rig.calls if call[:2] == ("player", "start")] == [
        ("player", "start", 22050),
        ("player", "start", 16000),
    ]


@pytest.mark.parametrize(
    "late",
    [
        ReplyDelta("t1", "Is it?"),
        Transcript("t1", ""),
        ConfirmationRequest("t1", "c1", "Sure?", EXPIRES),
        AudioStop("t1"),
    ],
    ids=lambda message: message.type,
)
@pytest.mark.parametrize("adopted", [False, True])
def test_late_messages_of_an_interrupted_turn_change_nothing(
    late: CoreMessage, adopted: bool
) -> None:
    rig = Rig()
    rig.start_conversation("t1")
    rig.wake()
    if adopted:
        rig.state("t2", LISTENING)

    rig.say(late)
    rig.state("t2", LISTENING)
    rig.speak()
    rig.transcript("t2", "hello")
    rig.state("t2", TurnStateName.DONE)

    assert rig.chimes == ["listening", "listening", "idle"]


def test_a_listening_turn_nobody_asked_for_is_ignored() -> None:
    rig = Rig()

    rig.state("t1", LISTENING)
    rig.say(AudioStart("t1", 22050))
    rig.audio(b"one")

    assert rig.played == []


def test_a_wake_that_crosses_a_confirmation_question_keeps_that_turn() -> None:
    rig = Rig()
    rig.start_conversation("t1")
    rig.wake()

    rig.ask("t1")
    rig.speak()
    rig.state("t1", THINKING)
    rig.reply("t1", "Very well.")
    rig.drain()
    rig.silence(3.0)

    assert rig.played == [b"pcm"]
    assert rig.media == ["quiet", "restore"]


def test_a_second_conversation_gets_its_own_quiet_and_restore() -> None:
    rig = Rig()
    rig.start_conversation("t1")
    rig.state("t1", CANCELLED)

    rig.start_conversation("t2")
    rig.state("t2", CANCELLED)

    assert rig.media == ["quiet", "restore", "quiet", "restore"]


def window(rig: Rig) -> None:
    rig.start_conversation()
    rig.reply("t1", "It is noon.")
    rig.drain()


MODES = {
    "idle": (lambda rig: None, False),
    "conversation": (lambda rig: rig.start_conversation(), True),
    "capture": (lambda rig: rig.wake(), True),
    "window": (window, True),
}


@pytest.mark.parametrize("mode", MODES)
def test_disconnecting_ends_the_conversation_with_an_error_chime(mode: str) -> None:
    arrange, was_open = MODES[mode]
    rig = Rig()
    arrange(rig)
    start = rig.mark()

    rig.endpoint.disconnected()
    rig.endpoint.connected()
    rig.state("t1", TurnStateName.DONE)
    scored = rig.detector.scored
    rig.feed(QUIET)
    sent = len(rig.sent)
    rig.wake()

    calls = [call for call in rig.calls[start:] if call[0] in ("player", "chime", "media")]
    assert calls[0] == ("player", "abort")
    assert calls[1 : 1 + 2 * was_open] == (
        [("chime", "error"), ("media", "restore")] if was_open else []
    )
    assert rig.detector.scored > scored
    assert len(rig.sent) == sent + 1
    assert rig.media.count("restore") == was_open
