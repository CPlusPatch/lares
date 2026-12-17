"""What the endpoint does when a turn ends: follow-up windows and the end of a conversation."""

import pytest
from endpoint_kit import DEAF_FRAMES, EXPIRES, PHRASE, QUIET, SPEECH, WAKE, Rig

from lares_satellite.protocol import (
    AudioStart,
    AudioStop,
    ConfirmationRequest,
    ReplyDelta,
    TurnState,
    TurnStateName,
    UtteranceEnd,
    Volume,
    VolumeChange,
    Wake,
)

DONE, FAILED, CANCELLED = TurnStateName.DONE, TurnStateName.FAILED, TurnStateName.CANCELLED
# Frames until a window of 0.5 s and one of 1 s close, after the deaf frames.
REPLY_WINDOW, QUESTION_WINDOW = 7, 13


def frames_until_over(rig: Rig) -> int:
    """Feeds quiet frames after the deaf ones until the conversation ends."""
    rig.feed(QUIET, DEAF_FRAMES)

    for count in range(1, 60):
        rig.feed(QUIET)
        if "restore" in rig.media:
            return count

    raise AssertionError("the window never closed")


def replied(rig: Rig, text: str) -> None:
    rig.start_conversation()
    rig.reply("t1", text)
    rig.drain()


@pytest.mark.parametrize(
    ("text", "frames"),
    [
        ("It is noon.", REPLY_WINDOW),
        ("Do you want the date too?", QUESTION_WINDOW),
        ('She asked "why?"', QUESTION_WINDOW),
        ("Is it (really)?  ", QUESTION_WINDOW),
        ("Really? Yes.", REPLY_WINDOW),
    ],
)
def test_the_window_after_a_reply_is_as_long_as_the_reply_asks_for(text: str, frames: int) -> None:
    rig = Rig()
    replied(rig, text)

    assert frames_until_over(rig) == frames
    assert rig.chimes == ["listening", "listening", "idle"]
    assert rig.media == ["quiet", "restore"]


def test_speaking_in_a_window_sends_a_wake_without_the_wake_word_and_five_frames() -> None:
    rig = Rig()
    replied(rig, "It is noon.")
    deaf = rig.feed(SPEECH, DEAF_FRAMES)
    quiet = rig.feed(QUIET, 4)

    speech = rig.feed(SPEECH, 2)

    assert rig.sent[-1] == Wake(400)
    assert rig.streamed[-5:] == [*quiet[-3:], *speech]
    assert not set(deaf) & set(rig.streamed)
    assert rig.chimes == ["listening", "listening"]


def test_a_wake_word_while_a_follow_up_is_sent_holds_audio_back_again() -> None:
    rig = Rig()
    rig.start_conversation()
    rig.reply("t1", "Done")
    rig.drain()
    rig.feed(QUIET, DEAF_FRAMES)
    rig.feed(SPEECH, 4)
    sent = len(rig.streamed)

    rig.wake(quiet_before=0)
    rig.feed(SPEECH, 4)

    assert len(rig.streamed) == sent


def test_only_frames_after_the_chime_and_tail_are_heard() -> None:
    rig = Rig()
    replied(rig, "It is noon.")

    rig.feed(SPEECH, DEAF_FRAMES + 2)

    assert rig.sent[-1] == Wake(160)


def test_the_window_utterance_ends_like_any_other_and_media_stays_quiet() -> None:
    rig = Rig()
    replied(rig, "It is noon.")
    rig.feed(QUIET, DEAF_FRAMES)

    rig.speak()

    assert rig.sent[-2:] == [Wake(160), UtteranceEnd()]
    assert rig.media == ["quiet"]


def test_a_follow_up_turn_is_a_new_turn_of_the_same_conversation() -> None:
    rig = Rig()
    replied(rig, "It is noon.")
    rig.feed(QUIET, DEAF_FRAMES)
    rig.speak()

    rig.state("t2", TurnStateName.LISTENING)
    rig.state("t2", TurnStateName.THINKING)
    rig.transcript("t2", "and the date")
    rig.reply("t2", "It is the 16th.")
    rig.drain()

    assert rig.chimes == ["listening", "listening", "listening"]
    assert frames_until_over(rig) == REPLY_WINDOW
    assert rig.media == ["quiet", "restore"]


@pytest.mark.parametrize(
    ("text", "follow_up"),
    [("It is noon.", {"reply_s": 0.0}), ("Is it noon?", {"question_s": 0.0})],
)
def test_a_window_of_zero_seconds_ends_the_conversation(
    text: str, follow_up: dict[str, float]
) -> None:
    rig = Rig(follow_up)
    rig.start_conversation()
    rig.reply("t1", text)
    assert rig.chimes == ["listening"]

    rig.drain()

    assert rig.chimes == ["listening", "idle"]
    assert rig.media == ["quiet", "restore"]


def test_the_window_waits_for_the_audio_to_drain() -> None:
    rig = Rig()
    rig.start_conversation()

    rig.reply("t1", "It is noon.")
    waiting = rig.chimes.copy()
    rig.drain()

    assert waiting == ["listening"]
    assert rig.chimes == ["listening", "listening"]


@pytest.mark.parametrize("text", ["Of course.", "Anything else?"])
def test_a_reply_that_ends_the_conversation_gets_no_window(text: str) -> None:
    rig = Rig()
    rig.start_conversation()

    rig.reply("t1", text, ends=True)
    waiting = rig.chimes.copy()
    rig.drain()

    assert waiting == ["listening"]
    assert rig.chimes == ["listening", "idle"]
    assert rig.media == ["quiet", "restore"]


def test_a_turn_that_is_done_after_the_audio_drained_opens_the_window() -> None:
    rig = Rig()
    rig.start_conversation()
    rig.say(AudioStart("t1", 22050), ReplyDelta("t1", "It is noon."), AudioStop("t1"))
    rig.drain()
    assert rig.chimes == ["listening"]

    rig.state("t1", DONE)

    assert rig.chimes == ["listening", "listening"]


def test_a_turn_without_a_reply_ends_the_conversation() -> None:
    rig = Rig()
    rig.start_conversation()
    rig.transcript("t1", "note this")

    rig.state("t1", DONE)

    assert rig.chimes == ["listening", "idle"]
    assert rig.media == ["quiet", "restore"]


def test_a_cancelled_turn_ends_the_conversation_and_silences_the_player() -> None:
    rig = Rig()
    rig.start_conversation()
    rig.say(AudioStart("t1", 22050))

    rig.state("t1", CANCELLED)

    assert rig.calls.count(("player", "abort")) == 2
    assert rig.chimes == ["listening", "idle"]
    assert rig.media == ["quiet", "restore"]


def test_nothing_heard_after_the_wake_word_gives_one_window_without_a_chime() -> None:
    rig = Rig()
    rig.start_conversation()
    rig.transcript("t1", "")

    rig.state("t1", DONE)
    rig.feed(SPEECH, 2)

    assert rig.chimes == ["listening"]
    assert rig.sent[-1] == Wake(160)


def test_the_window_after_nothing_was_heard_closes_with_the_question_length() -> None:
    rig = Rig()
    rig.start_conversation()
    rig.transcript("t1", "")
    rig.state("t1", DONE)

    rig.feed(QUIET, QUESTION_WINDOW - 1)
    assert rig.media == ["quiet"]
    rig.feed(QUIET)

    assert rig.chimes == ["listening", "idle"]
    assert rig.media == ["quiet", "restore"]


def test_nothing_heard_in_a_window_ends_the_conversation() -> None:
    rig = Rig()
    rig.start_conversation()
    rig.transcript("t1", "")
    rig.state("t1", DONE)
    rig.feed(QUIET, 2)
    rig.speak()
    rig.state("t2", TurnStateName.LISTENING)
    rig.state("t2", TurnStateName.THINKING)

    rig.transcript("t2", "  ")
    rig.state("t2", DONE)

    assert rig.chimes == ["listening", "idle"]
    assert rig.media == ["quiet", "restore"]


def test_nothing_heard_without_a_window_length_ends_the_conversation() -> None:
    rig = Rig({"question_s": 0.0})
    rig.start_conversation()
    rig.transcript("t1", "")

    rig.state("t1", DONE)

    assert rig.chimes == ["listening", "idle"]


def test_a_failed_turn_ends_with_the_error_chime() -> None:
    rig = Rig()
    rig.start_conversation()

    rig.state("t1", FAILED)

    assert rig.chimes == ["listening", "error"]
    assert rig.media == ["quiet", "restore"]


def test_a_failed_turn_the_core_spoke_in_ends_without_a_chime_after_the_audio() -> None:
    rig = Rig()
    rig.start_conversation()
    rig.say(AudioStart("t1", 22050))
    rig.audio(b"sorry")
    rig.say(AudioStop("t1"))

    rig.state("t1", FAILED)
    assert rig.media == ["quiet"]
    rig.drain()

    assert rig.chimes == ["listening"]
    assert rig.media == ["quiet", "restore"]


def test_a_failed_turn_does_not_chime_error_twice() -> None:
    rig = Rig()
    rig.start_conversation()

    rig.unavailable("t1")
    rig.state("t1", FAILED)

    assert rig.chimes == ["listening", "error"]
    assert rig.media == ["quiet", "restore"]


def ask_and_drain(rig: Rig) -> None:
    rig.start_conversation()
    rig.ask("t1")
    rig.drain()


def test_a_spoken_question_opens_a_window_for_the_answer() -> None:
    rig = Rig()
    rig.start_conversation()
    rig.ask("t1")
    assert rig.chimes == ["listening"]

    rig.drain()
    rig.feed(QUIET, DEAF_FRAMES)
    rig.speak()

    assert rig.chimes == ["listening", "listening"]
    assert rig.sent[-2:] == [Wake(160), UtteranceEnd()]
    assert rig.media == ["quiet"]


def test_a_confirmation_answered_with_the_wake_word_gets_no_window() -> None:
    rig = Rig()
    rig.start_conversation()
    rig.ask("t1")

    rig.wake()
    rig.speak()
    rig.drain()

    assert rig.sent[-2:] == [Wake(240, wake_word=PHRASE), UtteranceEnd()]
    assert rig.chimes == ["listening", "listening"]


def test_an_unanswered_question_keeps_the_conversation_until_the_turn_goes_on() -> None:
    rig = Rig()
    ask_and_drain(rig)
    rig.feed(QUIET, DEAF_FRAMES + QUESTION_WINDOW)

    assert rig.chimes == ["listening", "listening", "idle"]
    assert rig.media == ["quiet"]

    rig.drain()
    rig.state("t1", TurnStateName.THINKING)
    rig.reply("t1", "Cancelled it.")
    rig.drain()

    assert rig.chimes == ["listening", "listening", "idle", "listening"]
    assert frames_until_over(rig) == REPLY_WINDOW
    assert rig.media == ["quiet", "restore"]


def test_each_question_gets_one_window() -> None:
    rig = Rig()
    ask_and_drain(rig)
    rig.feed(QUIET, DEAF_FRAMES + QUESTION_WINDOW)

    rig.drain()
    rig.drain()
    assert rig.chimes == ["listening", "listening", "idle"]

    rig.say(
        ConfirmationRequest("t1", "c1", "Delete the note?", EXPIRES),
        AudioStart("t1", 22050),
        AudioStop("t1"),
    )
    rig.drain()

    assert rig.chimes == ["listening", "listening", "idle", "listening"]


def test_no_window_for_a_question_when_it_has_no_length() -> None:
    rig = Rig({"question_s": 0.0})
    ask_and_drain(rig)

    assert rig.chimes == ["listening"]
    assert rig.media == ["quiet"]


def test_the_wake_word_in_a_window_starts_the_utterance_over() -> None:
    rig = Rig()
    replied(rig, "It is noon.")
    rig.feed(QUIET, DEAF_FRAMES)
    rig.feed(SPEECH, 2)
    rig.state("t2", TurnStateName.LISTENING)

    rig.feed(WAKE)
    rig.state("t2", TurnStateName.CANCELLED)
    rig.state("t3", TurnStateName.LISTENING)
    rig.speak()

    assert rig.sent[-3:] == [Wake(160), Wake(240, wake_word=PHRASE), UtteranceEnd()]
    assert rig.media == ["quiet"]


def test_a_volume_change_steps_the_volume_and_opens_a_follow_up_window() -> None:
    rig = Rig()
    rig.start_conversation()

    rig.say(Volume("t1", VolumeChange.UP), TurnState("t1", DONE))
    rig.drain()

    assert rig.volumes == [VolumeChange.UP]
    assert rig.chimes == ["listening", "listening"]
    assert frames_until_over(rig) == REPLY_WINDOW


def test_a_volume_change_for_another_turn_is_ignored() -> None:
    rig = Rig()
    rig.start_conversation()

    rig.say(Volume("t2", VolumeChange.DOWN), TurnState("t1", DONE))
    rig.drain()

    assert rig.volumes == []
    assert rig.chimes == ["listening", "idle"]


def test_a_turn_without_a_reply_or_volume_change_ends_the_conversation() -> None:
    rig = Rig()
    rig.start_conversation()

    rig.say(TurnState("t1", DONE))
    rig.drain()

    assert rig.chimes == ["listening", "idle"]
    assert rig.media == ["quiet", "restore"]
