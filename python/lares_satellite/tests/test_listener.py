import numpy as np

from lares_satellite.listen import Event, Listener
from lares_satellite.vad import WINDOW, Endpointer

FRAME = np.zeros(1280, dtype=np.int16)


class FakeDetector:
    def __init__(self, scores: list[float]) -> None:
        self._scores = iter(scores)
        self.resets = 0

    def score(self, frame: np.ndarray) -> float:
        return next(self._scores, 0.0)

    def reset(self) -> None:
        self.resets += 1


class SpeechVad:
    """Reports speech for a number of windows, then silence."""

    def __init__(self, speech_windows: int) -> None:
        self._speech_windows = speech_windows
        self.resets = 0

    def probabilities(self, samples: np.ndarray) -> list[float]:
        probabilities = []
        for _ in range(len(samples) // WINDOW):
            probabilities.append(0.9 if self._speech_windows > 0 else 0.0)
            self._speech_windows -= 1

        return probabilities

    def reset(self) -> None:
        self.resets += 1


def listener(
    scores: list[float], speech_windows: int = 0, start_timeout_s: float = 5.0
) -> tuple[Listener, FakeDetector]:
    detector = FakeDetector(scores)
    endpointer = Endpointer(SpeechVad(speech_windows), start_timeout_s=start_timeout_s)

    return Listener(detector, endpointer, threshold=0.5), detector


def feed_all(listener: Listener, count: int) -> list[Event]:
    events = []
    for _ in range(count):
        if event := listener.feed(FRAME):
            events.append(event)

    return events


def test_quiet_frames_give_no_events() -> None:
    quiet, _ = listener([0.0, 0.05, 0.09])

    assert feed_all(quiet, 3) == []


def test_a_score_at_the_threshold_wakes() -> None:
    wakes, _ = listener([0.2, 0.5])

    assert feed_all(wakes, 2) == [Event("wake", 0.5)]


def test_a_low_peak_is_reported_as_near_once_the_score_drops() -> None:
    near, _ = listener([0.0, 0.2, 0.41, 0.3, 0.05, 0.0])

    events = feed_all(near, 6)

    assert events == [Event("near", 0.41)]
    assert str(events[0]) == "near  0.41"


def test_a_peak_below_the_floor_is_not_near() -> None:
    quiet, _ = listener([0.0, 0.09, 0.0])

    assert feed_all(quiet, 3) == []


def test_a_peak_that_wakes_is_not_also_near() -> None:
    wakes, _ = listener([0.3, 0.9], speech_windows=0)

    assert feed_all(wakes, 2) == [Event("wake", 0.9)]


def test_hearing_the_speech_after_a_wake_ends_with_its_duration() -> None:
    heard, detector = listener([0.9], speech_windows=20)
    events = [heard.feed(FRAME)]

    events += feed_all(heard, 30)

    assert [str(event) for event in events if event] == ["wake  0.90", "heard 1.4 s"]
    assert detector.resets == 1


def test_no_speech_after_a_wake_reports_it() -> None:
    silent, detector = listener([0.9], speech_windows=0, start_timeout_s=1.0)
    events = [silent.feed(FRAME)]

    events += feed_all(silent, 20)

    assert [str(event) for event in events if event] == ["wake  0.90", "no speech"]
    assert detector.resets == 1


def test_it_waits_for_the_wake_word_again_after_an_utterance() -> None:
    again, _ = listener([0.9, 0.0, 0.0, 0.7], speech_windows=0, start_timeout_s=0.5)
    events = [again.feed(FRAME)]

    events += feed_all(again, 15)

    assert [event.kind for event in events if event] == ["wake", "no speech", "wake"]
