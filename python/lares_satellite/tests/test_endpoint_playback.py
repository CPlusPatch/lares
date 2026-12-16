"""Reply audio, error messages and what the endpoint logs."""

import logging

import pytest
from endpoint_kit import DEAF_FRAMES, QUIET, SPEECH, Rig

from lares_satellite.endpoint import WORKING_FRAMES
from lares_satellite.protocol import (
    AudioStart,
    AudioStop,
    ErrorCode,
    ErrorMessage,
    ReplyDelta,
    TurnStateName,
)


def test_audio_reaches_the_player_only_while_a_stream_is_open() -> None:
    rig = Rig()
    rig.start_conversation()
    rig.audio(b"before")

    rig.say(AudioStart("t1", 22050))
    rig.audio(b"one")
    rig.say(AudioStop("t1"))
    rig.audio(b"after")

    assert rig.played == [b"one"]
    assert rig.calls[-2:] == [("player", "write", b"one"), ("player", "stop")]


def test_each_stream_starts_the_player_at_its_own_rate() -> None:
    rig = Rig()
    rig.start_conversation()

    rig.say(AudioStart("t1", 22050), AudioStop("t1"), AudioStart("t1", 16000))

    assert [call for call in rig.calls if call[:2] == ("player", "start")] == [
        ("player", "start", 22050),
        ("player", "start", 16000),
    ]


def test_cancelled_aborts_the_player_and_done_lets_queued_audio_finish() -> None:
    cancelled, done = Rig(), Rig()
    for rig in (cancelled, done):
        rig.start_conversation()
        rig.say(AudioStart("t1", 22050))
    start = cancelled.mark()

    cancelled.state("t1", TurnStateName.CANCELLED)
    done.state("t1", TurnStateName.DONE)
    done.audio(b"late")

    assert cancelled.calls[start] == ("player", "abort")
    assert done.calls[-1] == ("player", "stop")
    assert done.played == []


def test_a_stream_that_starts_during_capture_is_ignored_even_after_the_capture() -> None:
    rig = Rig()
    rig.start_conversation()
    rig.ask("t1")
    rig.wake()

    rig.say(AudioStart("t1", 22050))
    rig.audio(b"talking over")
    rig.speak()
    rig.audio(b"still the same stream")

    assert rig.played == [b"question"]
    assert [call for call in rig.calls if call[:2] == ("player", "start")] == [
        ("player", "start", 22050)
    ]


def test_a_stream_that_starts_in_a_window_closes_it() -> None:
    rig = Rig()
    rig.start_conversation()
    rig.ask("t1")
    rig.drain()
    rig.state("t1", TurnStateName.THINKING)

    rig.say(AudioStart("t1", 16000))
    rig.audio(b"reply")
    rig.feed(QUIET, DEAF_FRAMES)
    rig.feed(SPEECH, 4)

    assert rig.played[-1] == b"reply"
    assert rig.calls.count(("player", "start", 16000)) == 1
    assert len(rig.sent) == 2
    assert rig.media == ["quiet"]


def test_the_end_of_a_stream_alone_opens_no_window() -> None:
    rig = Rig()
    rig.start_conversation()
    rig.say(
        AudioStart("t1", 22050),
        AudioStop("t1"),
    )
    rig.drain()

    assert rig.chimes == ["listening"]


def test_speech_unavailable_chimes_error_once_per_turn_when_nothing_was_spoken() -> None:
    rig = Rig()
    rig.start_conversation()

    rig.unavailable("t1")
    rig.unavailable("t1")

    assert rig.chimes == ["listening", "error"]


def test_speech_unavailable_is_quiet_after_the_core_spoke_or_for_another_turn() -> None:
    rig = Rig()
    rig.start_conversation()
    rig.unavailable("other")

    rig.say(AudioStart("t1", 22050))
    rig.unavailable("t1")

    assert rig.chimes == ["listening"]


def test_other_errors_do_not_chime(caplog: pytest.LogCaptureFixture) -> None:
    rig = Rig()
    rig.start_conversation()

    with caplog.at_level(logging.INFO):
        rig.say(ErrorMessage(ErrorCode.BRAIN_UNAVAILABLE, "no brain", "t1"))

    assert rig.chimes == ["listening"]
    assert [(r.levelno, r.getMessage()) for r in caplog.records] == [
        (logging.WARNING, "The core reported brain_unavailable: no brain")
    ]


def test_info_logs_tell_what_happened(caplog: pytest.LogCaptureFixture) -> None:
    rig = Rig()

    with caplog.at_level(logging.INFO):
        rig.wake()
        rig.state("t1", TurnStateName.LISTENING)
        rig.speak()
        rig.state("t1", TurnStateName.THINKING)
        rig.transcript("t1", "delete my note")
        rig.say(ReplyDelta("t1", "Delete "), ReplyDelta("other", "x"))
        rig.ask("t1")
        rig.say(ReplyDelta("t1", "it?"))
        rig.state("t1", TurnStateName.CANCELLED)

    assert [(r.levelno, r.getMessage()) for r in caplog.records] == [
        (logging.INFO, "Heard the wake word (0.90)"),
        (logging.INFO, "Heard: delete my note"),
        (logging.INFO, "Asked: Delete the note?"),
        (logging.INFO, "Conversation over"),
    ]


def test_the_complete_reply_is_logged_when_the_turn_is_done(
    caplog: pytest.LogCaptureFixture,
) -> None:
    rig = Rig()
    rig.start_conversation()
    rig.say(ReplyDelta("t1", "It is "), ReplyDelta("t1", "noon."))

    with caplog.at_level(logging.INFO):
        rig.state("t1", TurnStateName.DONE)

    assert [r.getMessage() for r in caplog.records] == ["Replied: It is noon."]


def test_a_long_wait_chimes_every_few_seconds_until_the_reply_plays() -> None:
    rig = Rig()
    rig.start_conversation()

    rig.feed(QUIET, WORKING_FRAMES // 2)
    assert rig.chimes == ["listening"]
    rig.feed(QUIET, WORKING_FRAMES * 3 // 2)
    assert rig.chimes == ["listening", "working", "working"]

    rig.say(AudioStart("t1", 22050))
    rig.feed(QUIET, WORKING_FRAMES * 2)
    assert rig.chimes == ["listening", "working", "working"]


def test_a_tool_that_runs_after_the_first_words_chimes_too() -> None:
    rig = Rig()
    rig.start_conversation()
    rig.say(AudioStart("t1", 22050), AudioStop("t1"))
    rig.feed(QUIET, WORKING_FRAMES)
    assert rig.chimes == ["listening"]

    rig.drain()
    rig.feed(QUIET, WORKING_FRAMES)

    assert rig.chimes == ["listening", "working"]


def test_nothing_chimes_while_idle_or_waiting_for_an_answer() -> None:
    idle, asking = Rig(), Rig({"question_s": 0.0})
    asking.start_conversation()
    asking.ask("t1")
    asking.drain()

    idle.feed(QUIET, WORKING_FRAMES)
    asking.feed(QUIET, WORKING_FRAMES)

    assert idle.chimes == []
    assert asking.chimes == ["listening"]
