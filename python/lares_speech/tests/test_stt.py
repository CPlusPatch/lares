import asyncio
import time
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

from lares_speech.info import stt_info
from lares_speech.models import PARAKEET_V3
from lares_speech.stt import IdleModel, Recognizer, SttHandler


class FakeRecognizer:
    def __init__(self, text: str = "hello world", error: Exception | None = None) -> None:
        self.text = text
        self.error = error
        self.received: list[np.ndarray] = []

    def transcribe(self, samples: np.ndarray) -> str:
        self.received.append(samples)
        if self.error is not None:
            raise self.error

        return self.text


class Loader:
    def __init__(self, recognizer: FakeRecognizer) -> None:
        self.recognizer = recognizer
        self.loads = 0

    def __call__(self) -> Recognizer:
        self.loads += 1

        return self.recognizer


@asynccontextmanager
async def serving(model: IdleModel[Recognizer], socket: Path) -> AsyncGenerator[str]:
    uri = f"unix://{socket}"
    server = AsyncServer.from_uri(uri)
    await server.start(partial(SttHandler, stt_info(PARAKEET_V3), model))
    try:
        yield uri
    finally:
        await server.stop()


async def read_event(client: AsyncClient) -> Event:
    event = await asyncio.wait_for(client.read_event(), timeout=5)
    assert event is not None

    return event


async def transcribe(uri: str, chunks: list[AudioChunk], rate: int = 22050) -> Event:
    async with AsyncClient.from_uri(uri) as client:
        await client.write_event(Transcribe(language="en").event())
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


async def test_empty_audio_gives_empty_transcript_without_loading(tmp_path: Path) -> None:
    loader = Loader(FakeRecognizer())
    model = IdleModel(loader, 0)

    async with serving(model, tmp_path / "stt.sock") as uri:
        event = await transcribe(uri, [])

    assert Transcript.from_event(event).text == ""
    assert loader.loads == 0
    assert not model.loaded


async def test_recognizer_exception_gives_error_event(tmp_path: Path) -> None:
    model = IdleModel(Loader(FakeRecognizer(error=RuntimeError("boom"))), 0)

    async with serving(model, tmp_path / "stt.sock") as uri:
        event = await transcribe(uri, [stereo_chunk(2205)])

    assert Error.is_type(event.type)
    assert Error.from_event(event).code == "stt-failed"


async def test_model_unloads_when_idle_and_loads_again_on_next_call(tmp_path: Path) -> None:
    loader = Loader(FakeRecognizer())
    model = IdleModel(loader, 0.05)

    async with serving(model, tmp_path / "stt.sock") as uri:
        await transcribe(uri, [stereo_chunk(2205)])
        assert loader.loads == 1

        await asyncio.sleep(0.3)
        assert not model.loaded
        await transcribe(uri, [stereo_chunk(2205)])

    assert loader.loads == 2


async def test_model_stays_loaded_when_unload_after_is_zero(tmp_path: Path) -> None:
    loader = Loader(FakeRecognizer())
    model = IdleModel(loader, 0)

    async with serving(model, tmp_path / "stt.sock") as uri:
        await transcribe(uri, [stereo_chunk(2205)])
        await asyncio.sleep(0.2)
        await transcribe(uri, [stereo_chunk(2205)])

    assert model.loaded
    assert loader.loads == 1


async def test_concurrent_calls_load_the_model_once() -> None:
    loader = Loader(FakeRecognizer())
    model = IdleModel(loader, 0)

    await asyncio.gather(*(model.run(lambda r: r.transcribe(np.zeros(1))) for _ in range(4)))

    assert loader.loads == 1


async def test_model_is_not_unloaded_while_another_call_runs() -> None:
    loader = Loader(FakeRecognizer())
    model = IdleModel(loader, 0.05)

    def long_call(recognizer: Recognizer) -> bool:
        time.sleep(0.3)

        return model.loaded

    long_task = asyncio.create_task(model.run(long_call))
    await asyncio.sleep(0.05)
    await model.run(lambda r: r.transcribe(np.zeros(1)))
    assert await long_task
    assert loader.loads == 1


async def test_cancelled_call_keeps_the_model_until_the_work_ends() -> None:
    loader = Loader(FakeRecognizer())
    model = IdleModel(loader, 0.1)

    def slow(recognizer: Recognizer) -> None:
        time.sleep(0.3)

    task = asyncio.create_task(model.run(slow))
    await asyncio.sleep(0.1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    await asyncio.sleep(0.15)
    assert model.loaded

    await asyncio.sleep(0.35)
    assert not model.loaded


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
