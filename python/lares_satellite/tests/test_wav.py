import wave
from pathlib import Path

import numpy as np
import pytest

from lares_satellite.listen import WavError, peak_score, read_wav


def write_wav(path: Path, samples: np.ndarray, *, rate: int = 16000, channels: int = 1) -> Path:
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(channels)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(samples.astype("<i2").tobytes())

    return path


class CountingDetector:
    def __init__(self) -> None:
        self.frames: list[np.ndarray] = []
        self.resets = 0

    def score(self, frame: np.ndarray) -> float:
        self.frames.append(frame)

        return len(self.frames) / 100

    def reset(self) -> None:
        self.resets += 1


def test_reads_16khz_mono_samples(tmp_path: Path) -> None:
    path = write_wav(tmp_path / "ok.wav", np.array([1, -2, 300]))

    assert read_wav(path).tolist() == [1, -2, 300]


@pytest.mark.parametrize(
    ("rate", "channels", "expected"),
    [(44100, 1, "44100 Hz"), (16000, 2, "2 channel")],
)
def test_wrong_format_names_the_file_and_what_it_is(
    tmp_path: Path, rate: int, channels: int, expected: str
) -> None:
    path = write_wav(tmp_path / "bad.wav", np.zeros(8), rate=rate, channels=channels)

    with pytest.raises(WavError, match=expected) as error:
        read_wav(path)

    assert "bad.wav" in str(error.value)


def test_a_file_that_is_not_a_wav_is_an_error(tmp_path: Path) -> None:
    path = tmp_path / "text.wav"
    path.write_text("not audio")

    with pytest.raises(WavError, match=r"text\.wav"):
        read_wav(path)


def test_a_missing_file_is_an_error(tmp_path: Path) -> None:
    with pytest.raises(WavError, match=r"nope\.wav"):
        read_wav(tmp_path / "nope.wav")


def test_scores_from_a_fresh_detector_with_silence_before_and_after() -> None:
    detector = CountingDetector()
    samples = np.full(1280 * 10, 7, dtype=np.int16)

    peak = peak_score(detector, samples)

    assert detector.resets == 1
    assert len(detector.frames) == 25 + 10 + 6
    assert not detector.frames[24].any()
    assert (detector.frames[25] == 7).all()
    assert peak == 0.41
