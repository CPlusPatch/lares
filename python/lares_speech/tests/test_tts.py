import asyncio
from collections.abc import AsyncGenerator
from contextlib import AbstractAsyncContextManager, asynccontextmanager
from functools import partial
from pathlib import Path

import pytest
from wyoming.audio import AudioChunk, AudioStart, AudioStop
from wyoming.client import AsyncClient
from wyoming.error import Error
from wyoming.event import Event
from wyoming.info import Describe, Info
from wyoming.server import AsyncServer
from wyoming.tts import (
    Synthesize,
    SynthesizeChunk,
    SynthesizeStart,
    SynthesizeStop,
    SynthesizeStopped,
    SynthesizeVoice,
)

from lares_speech.idle import IdleModel
from lares_speech.info import tts_info
from lares_speech.language import LanguageDetector
from lares_speech.models import JARVIS_HIGH, SIWIS_MEDIUM, VOICES
from lares_speech.tts import (
    PRELOAD_EVENT,
    Synthesizer,
    TtsHandler,
    split_first_clause,
    split_sentences,
)

RATE = 1000
BYTES_PER_CHAR = 100


class FakeSynthesizer:
    def __init__(self, fail_on: str | None = None) -> None:
        self.fail_on = fail_on
        self.loads = 0
        self.texts: list[str] = []

    def load(self) -> "FakeSynthesizer":
        self.loads += 1

        return self

    def synthesize(self, text: str) -> bytes:
        self.texts.append(text)
        if text == self.fail_on:
            raise RuntimeError("boom")

        return bytes(len(text) * BYTES_PER_CHAR)


@asynccontextmanager
async def serving_voices(
    synthesizers: dict[str, FakeSynthesizer], socket: Path
) -> AsyncGenerator[str]:
    uri = f"unix://{socket}"
    server = AsyncServer.from_uri(uri)
    models: dict[str, IdleModel[Synthesizer]] = {
        language: IdleModel(fake.load, 0) for language, fake in synthesizers.items()
    }
    detector = LanguageDetector(tuple(synthesizers))
    info = tts_info(VOICES[language] for language in synthesizers)
    await server.start(partial(TtsHandler, info, models, detector, RATE))
    try:
        yield uri
    finally:
        await server.stop()


def serving(synthesizer: FakeSynthesizer, socket: Path) -> AbstractAsyncContextManager[str]:
    return serving_voices({"en": synthesizer}, socket)


async def read_event(client: AsyncClient) -> Event:
    event = await asyncio.wait_for(client.read_event(), timeout=5)
    assert event is not None

    return event


async def read_until(
    client: AsyncClient, last: type[AudioStop] | type[SynthesizeStopped]
) -> list[Event]:
    events = [await read_event(client)]
    while not last.is_type(events[-1].type):
        events.append(await read_event(client))

    return events


async def assert_still_answers_describe(client: AsyncClient) -> None:
    await client.write_event(Describe().event())

    assert Info.is_type((await read_event(client)).type)


def audio_bytes(events: list[Event]) -> int:
    return sum(len(AudioChunk.from_event(e).audio) for e in events if AudioChunk.is_type(e.type))


async def test_describe_lists_the_voice_and_streaming_support(tmp_path: Path) -> None:
    async with serving(FakeSynthesizer(), tmp_path / "tts.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(Describe().event())
            event = await read_event(client)

    [program] = Info.from_event(event).tts
    assert [voice.name for voice in program.voices] == [JARVIS_HIGH.name]
    assert program.voices[0].languages == list(JARVIS_HIGH.languages)
    assert program.supports_synthesize_streaming


async def test_one_shot_synthesize_gives_audio_start_chunks_and_stop(tmp_path: Path) -> None:
    synthesizer = FakeSynthesizer()

    async with serving(synthesizer, tmp_path / "tts.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(Synthesize(text="Hello there. How are you?").event())
            events = await read_until(client, AudioStop)

    start = AudioStart.from_event(events[0])
    assert (start.rate, start.width, start.channels) == (RATE, 2, 1)
    assert synthesizer.texts == ["Hello there.", "How are you?"]
    assert audio_bytes(events) == len("Hello there.How are you?") * BYTES_PER_CHAR


async def test_audio_chunks_are_at_most_100_ms(tmp_path: Path) -> None:
    async with serving(FakeSynthesizer(), tmp_path / "tts.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(Synthesize(text="Hello there").event())
            events = await read_until(client, AudioStop)

    chunks = [AudioChunk.from_event(e) for e in events if AudioChunk.is_type(e.type)]
    assert len(chunks) > 1
    assert all(len(chunk.audio) <= RATE // 10 * 2 for chunk in chunks)


async def test_streaming_synthesizes_each_sentence_before_stop_arrives(tmp_path: Path) -> None:
    synthesizer = FakeSynthesizer()

    async with serving(synthesizer, tmp_path / "tts.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(SynthesizeStart().event())
            await client.write_event(SynthesizeChunk(text="First sen").event())
            await client.write_event(SynthesizeChunk(text="tence. Second").event())
            await client.write_event(SynthesizeChunk(text=" one! Tail").event())

            first = [await read_event(client)]
            received = 0
            while received < len("First sentence.Second one!") * BYTES_PER_CHAR:
                first.append(await read_event(client))
                received = audio_bytes(first)
            assert synthesizer.texts == ["First sentence.", "Second one!"]

            await client.write_event(SynthesizeStop().event())
            rest = await read_until(client, SynthesizeStopped)

    assert AudioStart.is_type(first[0].type)
    assert synthesizer.texts == ["First sentence.", "Second one!", "Tail"]
    assert AudioStop.is_type(rest[-2].type)


async def test_synthesize_during_streaming_is_ignored(tmp_path: Path) -> None:
    synthesizer = FakeSynthesizer()

    async with serving(synthesizer, tmp_path / "tts.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(SynthesizeStart().event())
            await client.write_event(SynthesizeChunk(text="Hello world").event())
            await client.write_event(Synthesize(text="Hello world").event())
            await client.write_event(SynthesizeStop().event())
            events = await read_until(client, SynthesizeStopped)

    assert synthesizer.texts == ["Hello world"]
    assert audio_bytes(events) == len("Hello world") * BYTES_PER_CHAR


async def test_one_shot_works_again_after_a_streaming_session(tmp_path: Path) -> None:
    synthesizer = FakeSynthesizer()

    async with serving(synthesizer, tmp_path / "tts.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(SynthesizeStart().event())
            await client.write_event(SynthesizeStop().event())
            await read_until(client, SynthesizeStopped)
            await client.write_event(Synthesize(text="Again").event())
            await read_until(client, AudioStop)

    assert synthesizer.texts == ["Again"]


async def test_synthesize_start_closes_the_open_stream_first(tmp_path: Path) -> None:
    synthesizer = FakeSynthesizer()

    async with serving(synthesizer, tmp_path / "tts.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(SynthesizeStart().event())
            await client.write_event(SynthesizeChunk(text="Hello world").event())
            await client.write_event(SynthesizeStart().event())
            await client.write_event(SynthesizeChunk(text="Next one").event())
            await client.write_event(SynthesizeStop().event())
            events = await read_until(client, SynthesizeStopped)

    framing = [
        "start" if AudioStart.is_type(e.type) else "stop"
        for e in events
        if AudioStart.is_type(e.type) or AudioStop.is_type(e.type)
    ]
    assert framing == ["start", "stop", "start", "stop"]
    assert sum(SynthesizeStopped.is_type(e.type) for e in events) == 1
    assert synthesizer.texts == ["Hello world", "Next one"]


async def test_failure_after_audio_gives_error_then_closes_the_stream(tmp_path: Path) -> None:
    synthesizer = FakeSynthesizer(fail_on="Boom.")

    async with serving(synthesizer, tmp_path / "tts.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(SynthesizeStart().event())
            await client.write_event(SynthesizeChunk(text="First one. ").event())
            await client.write_event(SynthesizeChunk(text="Boom. ").event())
            await client.write_event(SynthesizeChunk(text="Later. ").event())
            await client.write_event(SynthesizeStop().event())
            events = await read_until(client, SynthesizeStopped)
            await assert_still_answers_describe(client)

    framing = [e for e in events if not AudioChunk.is_type(e.type)]
    assert AudioStart.is_type(framing[0].type)
    assert Error.from_event(framing[1]).code == "tts-failed"
    assert AudioStop.is_type(framing[2].type)
    assert SynthesizeStopped.is_type(framing[3].type)
    assert len(framing) == 4
    assert synthesizer.texts == ["First one.", "Boom."]


async def test_empty_text_gives_audio_start_and_stop_without_chunks(tmp_path: Path) -> None:
    synthesizer = FakeSynthesizer()

    async with serving(synthesizer, tmp_path / "tts.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(Synthesize(text="  ").event())
            events = await read_until(client, AudioStop)

    assert AudioStart.is_type(events[0].type)
    assert len(events) == 2
    assert synthesizer.texts == []
    assert synthesizer.loads == 0


async def test_text_over_the_limit_gives_error_and_is_not_synthesized(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("lares_speech.tts.MAX_CHARS", 20)
    synthesizer = FakeSynthesizer()

    async with serving(synthesizer, tmp_path / "tts.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(Synthesize(text="x" * 21).event())
            event = await read_event(client)
            await assert_still_answers_describe(client)

    assert Error.from_event(event).code == "text-too-long"
    assert synthesizer.texts == []


async def test_streaming_over_the_limit_gives_one_error_then_stops_cleanly(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("lares_speech.tts.MAX_CHARS", 20)
    synthesizer = FakeSynthesizer()

    async with serving(synthesizer, tmp_path / "tts.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(SynthesizeStart().event())
            for _ in range(3):
                await client.write_event(SynthesizeChunk(text="Ok. Ok. Ok. ").event())
            await client.write_event(SynthesizeStop().event())
            events = await read_until(client, SynthesizeStopped)
            await assert_still_answers_describe(client)

    codes = [Error.from_event(e).code for e in events if Error.is_type(e.type)]
    assert codes == ["text-too-long"]
    assert AudioStop.is_type(events[-2].type)
    assert synthesizer.texts == ["Ok.", "Ok.", "Ok."]


async def test_synthesis_exception_gives_error_event(tmp_path: Path) -> None:
    synthesizer = FakeSynthesizer(fail_on="Hello there")

    async with serving(synthesizer, tmp_path / "tts.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(Synthesize(text="Hello there").event())
            event = await read_event(client)
            await assert_still_answers_describe(client)

    assert Error.from_event(event).code == "tts-failed"


@pytest.mark.parametrize(
    ("text", "sentences", "rest"),
    [
        ("", [], ""),
        ("Hello", [], "Hello"),
        ("Hello.", [], "Hello."),
        ("Hello. ", ["Hello."], ""),
        ("One. Two! Three? Four", ["One.", "Two!", "Three?"], "Four"),
        ("Wait... Really", ["Wait..."], "Really"),
        ("Fine… ok", ["Fine…"], "ok"),
        ('She said "go." Then left', ['She said "go."'], "Then left"),
        ("(Done.) Next", ["(Done.)"], "Next"),
        ("It is 3.5 meters. Next", ["It is 3.5 meters."], "Next"),
        ("One.\nTwo", ["One."], "Two"),
        ("Item one\nItem two", ["Item one"], "Item two"),
        ("- a\n- b\n", ["- a", "- b"], ""),
        ("One.\n\nTwo", ["One."], "Two"),
        ("\n\n", [], ""),
    ],
)
def test_split_sentences(text: str, sentences: list[str], rest: str) -> None:
    assert split_sentences(text) == (sentences, rest)


@pytest.mark.parametrize(
    ("text", "clause", "rest"),
    [
        ("", None, ""),
        ("Certainly, sir, I will do that", None, "Certainly, sir, I will do that"),
        ("I checked the calendar for you, and ", "I checked the calendar for you,", "and "),
        ("Today we have 1,000 items in stock", None, "Today we have 1,000 items in stock"),
        ("One two three four, five", "One two three four,", "five"),
        ("One two three four; five", "One two three four;", "five"),
        ("One two three four: five", "One two three four:", "five"),
        ("One two, three four five, six", "One two, three four five,", "six"),
        ("One two three four,", None, "One two three four,"),
        ("No boundary in this text at all", None, "No boundary in this text at all"),
    ],
)
def test_split_first_clause(text: str, clause: str | None, rest: str) -> None:
    assert split_first_clause(text) == (clause, rest)


async def wait_for_texts(synthesizer: FakeSynthesizer, count: int) -> None:
    for _ in range(500):
        if len(synthesizer.texts) >= count:
            return
        await asyncio.sleep(0.01)


async def test_the_first_clause_starts_audio_before_a_sentence_ends(tmp_path: Path) -> None:
    synthesizer = FakeSynthesizer()

    async with serving(synthesizer, tmp_path / "tts.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(SynthesizeStart().event())
            await client.write_event(
                SynthesizeChunk(text="I checked the calendar for you, and ").event()
            )
            assert AudioStart.is_type((await read_event(client)).type)
            assert synthesizer.texts == ["I checked the calendar for you,"]

            await client.write_event(SynthesizeChunk(text="you have two meetings, both ").event())
            await client.write_event(SynthesizeChunk(text="before noon. Done").event())
            await client.write_event(SynthesizeStop().event())
            await read_until(client, SynthesizeStopped)

    assert synthesizer.texts == [
        "I checked the calendar for you,",
        "and you have two meetings, both before noon.",
        "Done",
    ]


async def test_a_clause_is_not_split_after_a_sentence_was_spoken(tmp_path: Path) -> None:
    synthesizer = FakeSynthesizer()
    text = "Done. Then I looked at the calendar for you, and "

    async with serving(synthesizer, tmp_path / "tts.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(Synthesize(text=text).event())
            await read_until(client, AudioStop)

    assert synthesizer.texts == ["Done.", "Then I looked at the calendar for you, and"]


async def test_preload_event_loads_every_voice(tmp_path: Path) -> None:
    english, french = FakeSynthesizer(), FakeSynthesizer()

    async with serving_voices({"en": english, "fr": french}, tmp_path / "tts.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(Event(type=PRELOAD_EVENT))
            for _ in range(500):
                if english.loads and french.loads:
                    break
                await asyncio.sleep(0.01)
            await assert_still_answers_describe(client)

    assert (english.loads, french.loads) == (1, 1)


ENGLISH = "Good evening, how are you doing today? "
FRENCH = "Il fait très beau aujourd'hui, nous allons sortir ensemble. "


async def speak_two_voices(
    tmp_path: Path, events: list[Event]
) -> tuple[FakeSynthesizer, FakeSynthesizer]:
    english, french = FakeSynthesizer(), FakeSynthesizer()

    async with serving_voices({"en": english, "fr": french}, tmp_path / "tts.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            for event in events:
                await client.write_event(event)
            await read_until(client, AudioStop)

    return english, french


async def test_describe_lists_every_configured_voice(tmp_path: Path) -> None:
    async with serving_voices(
        {"en": FakeSynthesizer(), "fr": FakeSynthesizer()}, tmp_path / "tts.sock"
    ) as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(Describe().event())
            event = await read_event(client)

    [program] = Info.from_event(event).tts
    assert [voice.name for voice in program.voices] == [JARVIS_HIGH.name, SIWIS_MEDIUM.name]
    assert [voice.languages for voice in program.voices] == [["en"], ["fr"]]


async def test_each_sentence_is_spoken_in_the_voice_of_its_language(tmp_path: Path) -> None:
    text = ENGLISH + FRENCH + "Thank you very much for coming."

    english, french = await speak_two_voices(tmp_path, [Synthesize(text=text).event()])

    assert english.texts == [ENGLISH.strip(), "Thank you very much for coming."]
    assert french.texts == [FRENCH.strip()]


async def test_a_voice_loads_only_when_it_is_used(tmp_path: Path) -> None:
    english, french = await speak_two_voices(tmp_path, [Synthesize(text=ENGLISH).event()])

    assert (english.loads, french.loads) == (1, 0)


@pytest.mark.parametrize("language", ["fr", "fr-FR", "fr_FR", "FR_fr"])
async def test_the_hint_with_or_without_a_region_speaks_a_short_sentence_in_that_voice(
    tmp_path: Path, language: str
) -> None:
    voice = SynthesizeVoice(language=language)

    english, french = await speak_two_voices(
        tmp_path, [Synthesize(text="Paris.", voice=voice).event()]
    )

    assert (english.texts, french.texts) == ([], ["Paris."])


@pytest.mark.parametrize("voice", [None, SynthesizeVoice(language="de"), SynthesizeVoice(name="x")])
async def test_an_absent_or_unknown_hint_speaks_a_short_sentence_in_the_default_voice(
    tmp_path: Path, voice: SynthesizeVoice | None
) -> None:
    english, french = await speak_two_voices(
        tmp_path, [Synthesize(text="Paris.", voice=voice).event()]
    )

    assert (english.texts, french.texts) == (["Paris."], [])


async def test_the_streaming_hint_applies_to_the_stream_and_not_to_the_next(
    tmp_path: Path,
) -> None:
    english, french = FakeSynthesizer(), FakeSynthesizer()

    async with serving_voices({"en": english, "fr": french}, tmp_path / "tts.sock") as uri:
        async with AsyncClient.from_uri(uri) as client:
            await client.write_event(SynthesizeStart(voice=SynthesizeVoice(language="fr")).event())
            await client.write_event(SynthesizeChunk(text="Paris.").event())
            await client.write_event(SynthesizeStop().event())
            await read_until(client, SynthesizeStopped)
            await client.write_event(SynthesizeStart().event())
            await client.write_event(SynthesizeChunk(text="Paris.").event())
            await client.write_event(SynthesizeStop().event())
            await read_until(client, SynthesizeStopped)

    assert french.texts == ["Paris."]
    assert english.texts == ["Paris."]
