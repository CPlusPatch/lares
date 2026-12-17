"""Speech-to-text: an offline recognizer, loaded on demand, behind a Wyoming handler."""

import asyncio
import logging
from pathlib import Path
from typing import Protocol

import numpy as np
import sherpa_onnx
from wyoming.asr import Transcribe, Transcript
from wyoming.audio import AudioChunk, AudioChunkConverter, AudioStart, AudioStop
from wyoming.error import Error
from wyoming.event import Event
from wyoming.info import Describe, Info
from wyoming.server import AsyncEventHandler

from lares_speech.idle import IdleModel

log = logging.getLogger(__name__)

SAMPLE_RATE = 16000
SAMPLE_WIDTH = 2
MAX_SECONDS = 60
MAX_BYTES = MAX_SECONDS * SAMPLE_RATE * SAMPLE_WIDTH
# Parakeet can return nothing for speech that starts or ends right at the edge of the audio.
PADDING = np.zeros(round(0.3 * SAMPLE_RATE), dtype=np.float32)


class Recognizer(Protocol):
    def transcribe(self, samples: np.ndarray) -> str:
        """Transcribes 16 kHz mono float32 samples in [-1, 1]."""
        ...


class SherpaRecognizer:
    def __init__(self, model_dir: Path, threads: int) -> None:
        self._recognizer = sherpa_onnx.OfflineRecognizer.from_transducer(
            encoder=str(model_dir / "encoder.int8.onnx"),
            decoder=str(model_dir / "decoder.int8.onnx"),
            joiner=str(model_dir / "joiner.int8.onnx"),
            tokens=str(model_dir / "tokens.txt"),
            num_threads=threads,
            model_type="nemo_transducer",
            decoding_method="greedy_search",
        )

    def transcribe(self, samples: np.ndarray) -> str:
        stream = self._recognizer.create_stream()
        stream.accept_waveform(SAMPLE_RATE, np.concatenate([PADDING, samples, PADDING]))
        self._recognizer.decode_stream(stream)

        return stream.result.text.strip()


class SttHandler(AsyncEventHandler):
    def __init__(
        self,
        info: Info,
        model: IdleModel[Recognizer],
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        super().__init__(reader, writer)
        self._info = info
        self._model = model
        self._language: str | None = None
        self._converter = _new_converter()
        self._audio = bytearray()
        self._overflowed = False

    async def handle_event(self, event: Event) -> bool:
        if Describe.is_type(event.type):
            await self.write_event(self._info.event())
        elif Transcribe.is_type(event.type):
            self._language = Transcribe.from_event(event).language
        elif AudioStart.is_type(event.type):
            self._converter = _new_converter()
            self._audio = bytearray()
            self._overflowed = False
        elif AudioChunk.is_type(event.type):
            await self._buffer(AudioChunk.from_event(event))
        elif AudioStop.is_type(event.type):
            if not self._overflowed:
                await self._transcribe()
        else:
            log.debug("Ignoring %s event", event.type)

        return True

    async def _buffer(self, chunk: AudioChunk) -> None:
        if self._overflowed:
            return

        audio = self._converter.convert(chunk).audio
        if len(self._audio) + len(audio) > MAX_BYTES:
            self._audio = bytearray()
            self._overflowed = True
            log.warning("Dropping audio longer than %d s", MAX_SECONDS)
            error = Error(text=f"Audio is longer than {MAX_SECONDS} s", code="audio-too-long")
            await self.write_event(error.event())
            return

        self._audio.extend(audio)

    async def _transcribe(self) -> None:
        pcm = bytes(self._audio)
        self._audio = bytearray()
        if not pcm:
            await self.write_event(Transcript(text="").event())
            return

        samples = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768

        try:
            text = await self._model.run(lambda recognizer: recognizer.transcribe(samples))
        except Exception:
            log.exception("Transcription failed")
            await self.write_event(Error(text="Transcription failed", code="stt-failed").event())
            return

        await self.write_event(Transcript(text=text).event())


def _new_converter() -> AudioChunkConverter:
    return AudioChunkConverter(rate=SAMPLE_RATE, width=SAMPLE_WIDTH, channels=1)
