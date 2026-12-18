import asyncio
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from functools import partial
from pathlib import Path

import numpy as np
import pytest
from wyoming.asr import Transcribe, Transcript
from wyoming.audio import AudioChunk, AudioStart, AudioStop
from wyoming.client import AsyncClient
from wyoming.error import Error
from wyoming.event import Event
from wyoming.info import Describe, Info
from wyoming.server import AsyncServer

from lares_speech.idle import IdleModel
from lares_speech.info import stt_info
from lares_speech.language import LanguageDetector
from lares_speech.models import PARAKEET_V3
from lares_speech.stt import Recognition, Recognizer, SttHandler


class FakeRecognizer:
    def __init__(
        self,
        text: str = "hello world",
        error: Exception | None = None,
        confidence: float | None = None,
    ) -> None:
        self.text = text
        self.confidence = confidence
        self.error = error
        self.received: list[np.ndarray] = []

    def transcribe(self, samples: np.ndarray) -> Recognition:
        self.received.append(samples)
        if self.error is not None:
            raise self.error

        return Recognition(self.text, self.confidence)


class Loader:
    def __init__(self, recognizer: FakeRecognizer) -> None:
        self.recognizer = recognizer
        self.loads = 0

    def __call__(self) -> Recognizer:
        self.loads += 1

        return self.recognizer


@asynccontextmanager
async def serving(
    model: IdleModel[Recognizer], socket: Path, languages: tuple[str, ...] = ("en",)
) -> AsyncGenerator[str]:
    uri = f"unix://{socket}"
    server = AsyncServer.from_uri(uri)
    await server.start(
        partial(SttHandler, stt_info(PARAKEET_V3), model, LanguageDetector(languages))
    )
    try:
        yield uri
    finally:
        await server.stop()


async def read_event(client: AsyncClient) -> Event:
    event = await asyncio.wait_for(client.read_event(), timeout=5)
    assert event is not None

    return event


async def transcribe(
    uri: str, chunks: list[AudioChunk], rate: int = 22050, language: str | None = "en"
) -> Event:
    async with AsyncClient.from_uri(uri) as client:
        await client.write_event(Transcribe(language=language).event())
        await client.write_event(AudioStart(rate=rate, width=2, channels=2).event())
        for chunk in chunks:
            await client.write_event(chunk.event())
        await client.write_event(AudioStop().event())

        return await read_event(client)


def stereo_chunk(frames: int, rate: int = 22050) -> AudioChunk:
    audio = np.full(frames * 2, 8192, dtype=np.int16).tobytes()

    return AudioChunk(rate=rate, width=2, channels=2, audio=audio)


async def test_describe_lists_the_model_and_its_languages(tmp_path: Path) -> None:
    model = IdleModel(Loader(FakeRecognizer()), 0)

    async with serving(model, tmp_path / "stt.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(Describe().event())
            event = await read_event(client)

    info = Info.from_event(event)
    [asr_model] = info.asr[0].models
    assert asr_model.name == PARAKEET_V3.name
    assert asr_model.languages == list(PARAKEET_V3.languages)


async def test_audio_arrives_as_16khz_mono_float32_and_transcript_returns(tmp_path: Path) -> None:
    recognizer = FakeRecognizer("turn on the lights")
    model = IdleModel(Loader(recognizer), 0)

    async with serving(model, tmp_path / "stt.sock") as uri:
        event = await transcribe(uri, [stereo_chunk(11025), stereo_chunk(11025)])

    assert Transcript.is_type(event.type)
    assert Transcript.from_event(event).text == "turn on the lights"
    [samples] = recognizer.received
    assert samples.dtype == np.float32
    assert abs(len(samples) - 16000) <= 2
    assert np.allclose(samples[100:-100], 0.25)


async def test_empty_audio_gives_empty_transcript_without_transcribing(tmp_path: Path) -> None:
    recognizer = FakeRecognizer()
    model = IdleModel(Loader(recognizer), 0)

    async with serving(model, tmp_path / "stt.sock") as uri:
        event = await transcribe(uri, [])

    assert Transcript.from_event(event).text == ""
    assert recognizer.received == []


async def test_the_model_starts_loading_at_audio_start(tmp_path: Path) -> None:
    loader = Loader(FakeRecognizer())
    model = IdleModel(loader, 0)

    async with serving(model, tmp_path / "stt.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(AudioStart(rate=16000, width=2, channels=1).event())
            for _ in range(500):
                if model.loaded:
                    break
                await asyncio.sleep(0.01)

    assert model.loaded
    assert loader.loads == 1


async def test_recognizer_exception_gives_error_event(tmp_path: Path) -> None:
    model = IdleModel(Loader(FakeRecognizer(error=RuntimeError("boom"))), 0)

    async with serving(model, tmp_path / "stt.sock") as uri:
        event = await transcribe(uri, [stereo_chunk(2205)])

    assert Error.is_type(event.type)
    assert Error.from_event(event).code == "stt-failed"


async def test_audio_over_the_limit_gives_error_and_is_not_transcribed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("lares_speech.stt.MAX_BYTES", 16000 * 2)
    recognizer = FakeRecognizer()
    model = IdleModel(Loader(recognizer), 0)

    async with serving(model, tmp_path / "stt.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(AudioStart(rate=16000, width=2, channels=1).event())
            for _ in range(3):
                audio = bytes(16000)
                await client.write_event(AudioChunk(16000, 2, 1, audio).event())
            event = await read_event(client)
            await client.write_event(AudioStop().event())
            await client.write_event(Describe().event())
            after = await read_event(client)

    assert Error.from_event(event).code == "audio-too-long"
    assert Info.is_type(after.type)
    assert recognizer.received == []


async def test_transcript_is_labelled_with_the_detected_language(tmp_path: Path) -> None:
    model = IdleModel(Loader(FakeRecognizer("Il fait très beau aujourd'hui, allons sortir.")), 0)

    async with serving(model, tmp_path / "stt.sock", ("en", "fr")) as uri:
        event = await transcribe(uri, [stereo_chunk(2205)])

    assert Transcript.from_event(event).language == "fr"


@pytest.mark.parametrize(("hint", "expected"), [("fr-FR", "fr"), ("de", "en"), (None, "en")])
async def test_a_short_text_takes_the_hint_when_configured_else_the_default(
    tmp_path: Path, hint: str | None, expected: str
) -> None:
    model = IdleModel(Loader(FakeRecognizer("Paris.")), 0)

    async with serving(model, tmp_path / "stt.sock", ("en", "fr")) as uri:
        event = await transcribe(uri, [stereo_chunk(2205)], language=hint)

    assert Transcript.from_event(event).language == expected


async def test_the_hint_does_not_carry_to_the_next_utterance(tmp_path: Path) -> None:
    model = IdleModel(Loader(FakeRecognizer("Paris.")), 0)

    async with serving(model, tmp_path / "stt.sock", ("en", "fr")) as uri:
        async with AsyncClient.from_uri(uri) as client:
            languages: list[str | None] = []
            for hint in ("fr", None):
                if hint:
                    await client.write_event(Transcribe(language=hint).event())
                await client.write_event(AudioStart(rate=22050, width=2, channels=2).event())
                await client.write_event(stereo_chunk(2205).event())
                await client.write_event(AudioStop().event())
                languages.append(Transcript.from_event(await read_event(client)).language)

    assert languages == ["fr", "en"]


async def test_an_empty_transcript_has_no_language(tmp_path: Path) -> None:
    model = IdleModel(Loader(FakeRecognizer("")), 0)

    async with serving(model, tmp_path / "stt.sock", ("en", "fr")) as uri:
        event = await transcribe(uri, [stereo_chunk(2205)])

    assert Transcript.from_event(event).language is None


async def test_the_hint_of_an_utterance_without_audio_is_dropped(tmp_path: Path) -> None:
    model = IdleModel(Loader(FakeRecognizer("Paris.")), unload_after=0)

    async with serving(model, tmp_path / "stt.sock", ("en", "fr")) as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(Transcribe(language="fr").event())
            await client.write_event(AudioStart(rate=22050, width=2, channels=2).event())
            await client.write_event(AudioStop().event())
            await read_event(client)

            await client.write_event(AudioStart(rate=22050, width=2, channels=2).event())
            await client.write_event(stereo_chunk(2205).event())
            await client.write_event(AudioStop().event())
            event = await read_event(client)

    assert Transcript.from_event(event).language == "en"


async def test_the_transcript_carries_the_confidence_rounded(tmp_path: Path) -> None:
    model = IdleModel(Loader(FakeRecognizer("Paris.", confidence=0.87654)), 0)

    async with serving(model, tmp_path / "stt.sock") as uri:
        event = await transcribe(uri, [stereo_chunk(2205)])

    assert event.data["lares_confidence"] == 0.877


async def test_an_empty_transcript_has_no_confidence(tmp_path: Path) -> None:
    model = IdleModel(Loader(FakeRecognizer("", confidence=0.9)), 0)

    async with serving(model, tmp_path / "stt.sock") as uri:
        event = await transcribe(uri, [stereo_chunk(2205)])

    assert "lares_confidence" not in event.data
