import numpy as np
import pytest

from lares_models import default_cache_dir, is_cached, model_dir
from lares_speech.models import JARVIS_HIGH
from lares_speech.tts import PiperSynthesizer, piper_sample_rate

pytestmark = pytest.mark.skipif(
    not is_cached(JARVIS_HIGH, default_cache_dir()),
    reason="Jarvis voice is not in the cache; run `lares-speech tts` once to download it",
)


def test_synthesizes_a_sentence_at_22050_hz() -> None:
    directory = model_dir(JARVIS_HIGH, default_cache_dir())
    synthesizer = PiperSynthesizer(directory, JARVIS_HIGH)

    pcm = synthesizer.synthesize("Good evening. All systems are running.")

    samples = np.frombuffer(pcm, dtype=np.int16)
    assert piper_sample_rate(directory, JARVIS_HIGH) == 22050
    assert len(samples) > 22050
    assert np.abs(samples).max() > 1000
