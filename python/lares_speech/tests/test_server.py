import asyncio
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from functools import partial
from pathlib import Path

from wyoming.client import AsyncClient
from wyoming.info import Describe, Info
from wyoming.server import AsyncServer

from lares_speech.info import stt_info, tts_info
from lares_speech.models import PARAKEET_V3
from lares_speech.server import InfoHandler


@asynccontextmanager
async def serving(info: Info, socket: Path) -> AsyncGenerator[str]:
    uri = f"unix://{socket}"
    server = AsyncServer.from_uri(uri)
    await server.start(partial(InfoHandler, info))
    try:
        yield uri
    finally:
        await server.stop()


async def describe(uri: str) -> Info:
    async with AsyncClient.from_uri(uri) as client:
        await client.write_event(Describe().event())
        event = await asyncio.wait_for(client.read_event(), timeout=5)

    assert event is not None
    assert Info.is_type(event.type)

    return Info.from_event(event)


async def test_stt_answers_describe_with_asr_program(tmp_path: Path) -> None:
    async with serving(stt_info(PARAKEET_V3), tmp_path / "stt.sock") as uri:
        info = await describe(uri)

    assert [program.name for program in info.asr] == ["lares-stt"]
    assert [model.name for model in info.asr[0].models] == [PARAKEET_V3.name]
    assert info.tts == []


async def test_tts_answers_describe_with_tts_program(tmp_path: Path) -> None:
    async with serving(tts_info(), tmp_path / "tts.sock") as uri:
        info = await describe(uri)

    assert [program.name for program in info.tts] == ["lares-tts"]
    assert info.tts[0].voices == []
    assert info.asr == []
