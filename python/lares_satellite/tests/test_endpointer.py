import numpy as np

from lares_satellite.vad import WINDOW, Endpointer, Status

FRAME = np.zeros(WINDOW, dtype=np.int16)


class ScriptedVad:
    """Gives one scripted probability per fed window, whatever the audio."""

    def __init__(self, probabilities: list[float]) -> None:
        self._remaining = list(probabilities)
        self.resets = 0

    def probabilities(self, samples: np.ndarray) -> list[float]:
        count = len(samples) // WINDOW
        taken, self._remaining = self._remaining[:count], self._remaining[count:]

        return taken

    def reset(self) -> None:
        self.resets += 1


def run(
    probabilities: list[float], *, after_wake: bool = False, **options: float
) -> tuple[Status, int]:
    """Feeds one window at a time and returns the final status and the windows used."""
    endpointer = Endpointer(ScriptedVad(probabilities), **options)
    endpointer.reset(after_wake=after_wake)

    for used, _ in enumerate(probabilities, start=1):
        status = endpointer.feed(FRAME)
        if status is not Status.LISTENING:
            return status, used

    return Status.LISTENING, len(probabilities)


def test_ends_after_speech_then_silence() -> None:
    status, used = run([0.9] * 10 + [0.1] * 20)

    assert status is Status.END
    assert used == 10 + 16


def test_keeps_listening_while_silence_is_shorter_than_the_limit() -> None:
    status, _ = run([0.9] * 10 + [0.1] * 15)

    assert status is Status.LISTENING


def test_a_pause_inside_speech_does_not_end_it() -> None:
    status, _ = run([0.9] * 10 + [0.1] * 10 + [0.9] * 10 + [0.1] * 10)

    assert status is Status.LISTENING


def test_no_speech_after_the_start_timeout() -> None:
    status, used = run([0.1] * 200, start_timeout_s=1.0)

    assert status is Status.NO_SPEECH
    assert used == 32


def test_the_onset_is_kept_when_quiet_follows_in_the_same_frame() -> None:
    endpointer = Endpointer(ScriptedVad([0.1] * 2 + [0.9] * 5 + [0.1]))

    endpointer.feed(np.zeros(WINDOW * 8, dtype=np.int16))

    assert endpointer.speaking
    assert endpointer.since_onset == 6 * WINDOW


def test_a_short_blip_is_not_speech() -> None:
    status, _ = run([0.1] * 5 + [0.9] * 4 + [0.1] * 100, start_timeout_s=1.0)

    assert status is Status.NO_SPEECH


def test_a_run_of_150_ms_counts_as_speech() -> None:
    status, _ = run([0.9] * 5 + [0.1] * 100, start_timeout_s=1.0)

    assert status is Status.END


def test_speech_that_never_stops_ends_at_the_maximum() -> None:
    status, used = run([0.9] * 200, max_s=2.0)

    assert status is Status.END
    assert used == 63


def test_probability_between_the_thresholds_keeps_speech_going_once_started() -> None:
    status, _ = run([0.9] * 10 + [0.4] * 100)

    assert status is Status.LISTENING


def test_probability_between_the_thresholds_does_not_start_speech() -> None:
    status, _ = run([0.4] * 100, start_timeout_s=1.0)

    assert status is Status.NO_SPEECH


def test_a_probability_below_the_lower_threshold_counts_as_silence() -> None:
    status, used = run([0.9] * 10 + [0.34] * 20)

    assert status is Status.END
    assert used == 26


def test_reset_clears_the_state_and_the_vad() -> None:
    vad = ScriptedVad([0.9] * 10 + [0.1] * 40)
    endpointer = Endpointer(vad)
    for _ in range(10):
        endpointer.feed(FRAME)

    endpointer.reset()
    statuses = [endpointer.feed(FRAME) for _ in range(30)]

    assert vad.resets == 2
    assert Status.END not in statuses


def test_a_longer_frame_uses_every_window_and_stops_at_the_first_end() -> None:
    endpointer = Endpointer(ScriptedVad([0.9] * 10 + [0.1] * 30))

    status = endpointer.feed(np.zeros(WINDOW * 40, dtype=np.int16))

    assert status is Status.END


def test_reset_can_shorten_the_start_timeout_until_the_next_reset() -> None:
    endpointer = Endpointer(ScriptedVad([0.0] * 40), start_timeout_s=5.0)
    endpointer.reset(start_timeout_s=0.1)
    used = 0

    while endpointer.feed(FRAME) is Status.LISTENING:
        used += 1
    endpointer.reset()
    status, _ = run([0.0] * 40)

    assert used + 1 == 4
    assert status is Status.LISTENING


def test_speaking_is_true_from_the_first_confirmed_speech_until_reset() -> None:
    endpointer = Endpointer(ScriptedVad([0.9] * 5 + [0.0] * 2))

    flags = []
    for _ in range(7):
        endpointer.feed(FRAME)
        flags.append(endpointer.speaking)
    endpointer.reset()

    assert flags == [False, False, False, False, True, True, True]
    assert not endpointer.speaking


def test_waiting_for_speech_does_not_shorten_a_late_utterance() -> None:
    endpointer = Endpointer(ScriptedVad([0.0] * 20 + [0.9] * 100), max_s=1.0)
    endpointer.reset(start_timeout_s=1.0)

    statuses = [endpointer.feed(FRAME) for _ in range(60)]

    assert set(statuses) == {Status.LISTENING}


def test_speech_that_ends_within_the_wake_tail_is_ignored_and_its_silence_ends_nothing() -> None:
    status, _ = run([0.9] * 10 + [0.1] * 30, after_wake=True)

    assert status is Status.LISTENING


def test_a_burst_still_running_past_the_wake_tail_counts() -> None:
    status, used = run([0.9] * 20 + [0.1] * 20, after_wake=True)

    assert status is Status.END
    assert used == 20 + 16


def test_a_burst_after_the_wake_tail_counts() -> None:
    status, _ = run([0.1] * 20 + [0.9] * 10 + [0.1] * 20, after_wake=True)

    assert status is Status.END


def test_the_wake_tail_does_not_stop_the_start_timeout() -> None:
    status, used = run([0.9] * 10 + [0.1] * 40, after_wake=True, start_timeout_s=1.0)

    assert status is Status.NO_SPEECH
    assert used == 32


def test_a_plain_reset_counts_speech_at_once() -> None:
    status, _ = run([0.9] * 10 + [0.1] * 20)

    assert status is Status.END
