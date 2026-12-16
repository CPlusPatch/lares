from pathlib import Path

import numpy as np
import pytest

from lares_models import default_cache_dir, is_cached, model_dir
from lares_satellite.listen import peak_score, read_wav
from lares_satellite.models import OPENWAKEWORD, SILERO_VAD, STOCK_WAKE_WORDS
from lares_satellite.vad import WINDOW, SileroVad
from lares_satellite.wake import WakeDetector, WakeError, load_head

REPLAY = Path(__file__).parents[3] / "tests" / "replay"

pytestmark = pytest.mark.skipif(
    not (
        is_cached(OPENWAKEWORD, default_cache_dir()) and is_cached(SILERO_VAD, default_cache_dir())
    ),
    reason="Wake word and VAD models are not in the cache; run `lares-satellite listen` once",
)


@pytest.fixture(scope="module")
def wake_dir() -> Path:
    return model_dir(OPENWAKEWORD, default_cache_dir())


@pytest.fixture(scope="module")
def detector(wake_dir: Path) -> WakeDetector:
    head = load_head(wake_dir / STOCK_WAKE_WORDS["hey_jarvis"])

    return WakeDetector(wake_dir / "melspectrogram.onnx", wake_dir / "embedding_model.onnx", head)


@pytest.fixture(scope="module")
def vad() -> SileroVad:
    return SileroVad(model_dir(SILERO_VAD, default_cache_dir()) / "silero_vad.onnx")


def test_the_wake_word_recording_scores_high(detector: WakeDetector) -> None:
    assert peak_score(detector, read_wav(REPLAY / "time-wake.wav")) > 0.9


def test_speech_without_the_wake_word_scores_low(detector: WakeDetector) -> None:
    assert peak_score(detector, read_wav(REPLAY / "time.wav")) < 0.1


def test_a_model_that_is_not_a_head_is_rejected(wake_dir: Path) -> None:
    with pytest.raises(WakeError, match=r"melspectrogram.onnx doesn't take \(1, 16, 96\)"):
        load_head(wake_dir / "melspectrogram.onnx")


def test_a_file_that_is_not_a_model_is_rejected(tmp_path: Path) -> None:
    path = tmp_path / "bad.onnx"
    path.write_text("not a model")

    with pytest.raises(WakeError, match=r"bad\.onnx"):
        load_head(path)


def test_vad_hears_speech_but_not_silence(vad: SileroVad) -> None:
    speech = read_wav(REPLAY / "time.wav")

    vad.reset()
    speech_probabilities = vad.probabilities(speech)
    vad.reset()
    silence_probabilities = vad.probabilities(np.zeros(16000, dtype=np.int16))

    assert len(speech_probabilities) == len(speech) // WINDOW
    assert max(speech_probabilities) > 0.8
    assert max(silence_probabilities) < 0.2


def test_vad_gives_the_same_probabilities_for_any_chunking(vad: SileroVad) -> None:
    speech = read_wav(REPLAY / "time.wav")[:16000]

    vad.reset()
    whole = vad.probabilities(speech)
    vad.reset()
    pieces = [
        p
        for start in range(0, len(speech), 700)
        for p in vad.probabilities(speech[start : start + 700])
    ]

    assert pieces == whole
