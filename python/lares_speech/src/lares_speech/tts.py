"""Text-to-speech: Piper voices, loaded on demand, behind a Wyoming handler."""

import asyncio
import json
import logging
import re
from collections.abc import Callable
from pathlib import Path
from typing import Protocol

from piper_tts import PiperVoice
from wyoming.audio import AudioChunk, AudioStart, AudioStop
from wyoming.error import Error
from wyoming.event import Event
from wyoming.info import Describe, Info
from wyoming.server import AsyncEventHandler
from wyoming.tts import (
    Synthesize,
    SynthesizeChunk,
    SynthesizeStart,
    SynthesizeStop,
    SynthesizeStopped,
    SynthesizeVoice,
)

from lares_models import ModelSpec
from lares_speech.idle import IdleModel
from lares_speech.language import LanguageDetector, primary_language

log = logging.getLogger(__name__)

SAMPLE_WIDTH = 2
CHANNELS = 1
CHUNK_SECONDS = 0.1
MAX_CHARS = 10_000
PRELOAD_EVENT = "lares-preload"
FIRST_CLAUSE_MIN_WORDS = 4

# A sentence ends at ./!/?/… plus closing quotes or brackets before whitespace, or at a newline.
_SENTENCE_END = re.compile(r"""[.!?\u2026]+["'\u201d\u2019)\]]*\s+|\n\s*""")
# A clause ends at , ; or : before whitespace, so "1,000" never splits.
_CLAUSE_END = re.compile(r"[,;:]\s+")


class Synthesizer(Protocol):
    def synthesize(self, text: str) -> bytes:
        """Returns 16-bit mono PCM at the voice's sample rate for `text`."""
        ...


class PiperSynthesizer:
    def __init__(self, model_dir: Path, spec: ModelSpec) -> None:
        self._voice = PiperVoice.load(_onnx_path(model_dir, spec))

    def synthesize(self, text: str) -> bytes:
        return b"".join(chunk.audio_int16_bytes for chunk in self._voice.synthesize(text))


def piper_sample_rate(model_dir: Path, spec: ModelSpec) -> int:
    """Reads the voice's sample rate from its config, without loading the model."""
    onnx = _onnx_path(model_dir, spec)
    config = json.loads(onnx.with_name(onnx.name + ".json").read_text())

    return config["audio"]["sample_rate"]


def _onnx_path(model_dir: Path, spec: ModelSpec) -> Path:
    return next(model_dir / file.path for file in spec.files if file.path.endswith(".onnx"))


def split_sentences(text: str) -> tuple[list[str], str]:
    """Splits `text` into its finished sentences and the unfinished rest."""
    sentences: list[str] = []
    start = 0

    for match in _SENTENCE_END.finditer(text):
        sentence = text[start : match.end()].strip()
        if sentence:
            sentences.append(sentence)
        start = match.end()

    return sentences, text[start:]


def split_first_clause(text: str) -> tuple[str | None, str]:
    """Splits off the first clause when it has enough words, else returns `(None, text)`."""
    for match in _CLAUSE_END.finditer(text):
        clause = text[: match.start() + 1].strip()
        if len(clause.split()) >= FIRST_CLAUSE_MIN_WORDS:
            return clause, text[match.end() :]

    return None, text


class TtsHandler(AsyncEventHandler):
    """Speaks each sentence in the voice of its language, the first of `voices` by default."""

    def __init__(
        self,
        info: Info,
        voices: dict[str, IdleModel[Synthesizer]],
        detector: LanguageDetector,
        sample_rate: int,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        super().__init__(reader, writer)
        self._info = info
        self._voices = voices
        self._detector = detector
        self._default = next(iter(voices))
        self._sample_rate = sample_rate
        self._chunk_bytes = int(sample_rate * CHUNK_SECONDS) * SAMPLE_WIDTH * CHANNELS
        self._streaming = False
        self._reset()

    def _reset(self) -> None:
        self._hint = self._default
        self._pending = ""
        self._chars = 0
        self._started = False
        self._spoken = False
        self._failed = False

    async def handle_event(self, event: Event) -> bool:
        if Describe.is_type(event.type):
            await self.write_event(self._info.event())
        elif SynthesizeStart.is_type(event.type):
            if self._streaming:
                await self._finish()
            self._streaming = True
            self._reset()
            self._set_hint(SynthesizeStart.from_event(event).voice)
        elif SynthesizeChunk.is_type(event.type) and self._streaming:
            await self._feed(SynthesizeChunk.from_event(event).text)
        elif SynthesizeStop.is_type(event.type) and self._streaming:
            await self._finish()
            await self.write_event(SynthesizeStopped().event())
            self._streaming = False
        elif Synthesize.is_type(event.type) and not self._streaming:
            self._reset()
            synthesize = Synthesize.from_event(event)
            self._set_hint(synthesize.voice)
            await self._feed(synthesize.text)
            await self._finish()
        elif event.type == PRELOAD_EVENT:
            for voice in self._voices.values():
                voice.preload()
        else:
            log.debug("Ignoring %s event", event.type)

        return True

    def _set_hint(self, voice: SynthesizeVoice | None) -> None:
        language = primary_language(voice.language if voice else None)
        self._hint = language if language in self._voices else self._default

    async def _feed(self, text: str) -> None:
        if self._failed:
            return

        self._chars += len(text)
        if self._chars > MAX_CHARS:
            log.warning("Dropping text longer than %d characters", MAX_CHARS)
            await self._fail(f"Text is longer than {MAX_CHARS} characters", "text-too-long")
            return

        sentences, self._pending = split_sentences(self._pending + text)

        for sentence in sentences:
            await self._speak(sentence)

        # Only the first chunk may be a clause: first audio sooner, later chunks keep prosody.
        if not sentences and not self._spoken:
            clause, self._pending = split_first_clause(self._pending)
            if clause:
                await self._speak(clause)

    async def _finish(self) -> None:
        rest = self._pending.strip()
        self._pending = ""

        if rest:
            await self._speak(rest)

        if not self._failed:
            await self._start_audio()

        if self._started:
            await self.write_event(AudioStop().event())

        self._reset()

    async def _speak(self, text: str) -> None:
        self._spoken = True
        language = self._detector.detect(text, self._hint)
        pcm = await self._run(language, lambda synthesizer: synthesizer.synthesize(text))
        if not pcm:
            return

        await self._start_audio()

        for offset in range(0, len(pcm), self._chunk_bytes):
            audio = pcm[offset : offset + self._chunk_bytes]
            chunk = AudioChunk(self._sample_rate, SAMPLE_WIDTH, CHANNELS, audio)
            await self.write_event(chunk.event())

    async def _start_audio(self) -> None:
        if not self._started:
            self._started = True
            await self.write_event(AudioStart(self._sample_rate, SAMPLE_WIDTH, CHANNELS).event())

    async def _run[R](self, language: str, fn: Callable[[Synthesizer], R]) -> R | None:
        if self._failed:
            return None

        try:
            return await self._voices[language].run(fn)
        except Exception:
            log.exception("Synthesis failed")
            await self._fail("Synthesis failed", "tts-failed")

            return None

    async def _fail(self, text: str, code: str) -> None:
        self._failed = True
        self._pending = ""
        await self.write_event(Error(text=text, code=code).event())
