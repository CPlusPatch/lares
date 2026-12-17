import wave
from pathlib import Path

import numpy as np
import pytest
from wyoming.audio import AudioChunk, AudioChunkConverter

from lares_models import (
    ModelFile,
    default_cache_dir,
    download_file,
    file_url,
    is_cached,
    model_dir,
)
from lares_speech.models import PARAKEET_V3
from lares_speech.stt import SherpaRecognizer

EN_WAV = ModelFile(
    "test_wavs/en.wav",
    "148b936b43ce7c546a866e64da059f0458aee2d65e617f16e9d94f06e8d99ed6",
    184608,
)

pytestmark = pytest.mark.skipif(
    not is_cached(PARAKEET_V3, default_cache_dir()),
    reason="Parakeet model is not in the cache; run `lares-speech stt` once to download it",
)


def read_wav_16khz_mono(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as wav:
        chunk = AudioChunk(
            rate=wav.getframerate(),
            width=wav.getsampwidth(),
            channels=wav.getnchannels(),
            audio=wav.readframes(wav.getnframes()),
        )

    chunk = AudioChunkConverter(rate=16000, width=2, channels=1).convert(chunk)

    return np.frombuffer(chunk.audio, dtype=np.int16).astype(np.float32) / 32768


def test_transcribes_the_english_sample(tmp_path: Path) -> None:
    wav = tmp_path / "en.wav"
    download_file(file_url(PARAKEET_V3, EN_WAV.path), wav, EN_WAV)
    recognizer = SherpaRecognizer(model_dir(PARAKEET_V3, default_cache_dir()), threads=2)

    recognition = recognizer.transcribe(read_wav_16khz_mono(wav))
    text = recognition.text.lower()

    assert "ask not what your country can do for you" in text
    assert "do for your country" in text
    assert recognition.confidence is not None
    assert 0 < recognition.confidence <= 1
