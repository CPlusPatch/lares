"""Plays the assistant's reply audio, one stream after another."""

import asyncio
import logging
from collections import deque
from collections.abc import Callable

from lares_satellite.audio import AudioError, Speaker

log = logging.getLogger(__name__)


class _Stream:
    """One reply's audio: chunks in order, then None."""

    def __init__(self, rate: int) -> None:
        self.rate = rate
        self.chunks: asyncio.Queue[bytes | None] = asyncio.Queue()


class Player:
    """Replies arrive faster than they play, so audio is buffered without limit."""

    def __init__(self, target: str, on_drained: Callable[[], None]) -> None:
        self._target = target
        self._on_drained = on_drained
        self._streams: deque[_Stream] = deque()
        self._open: _Stream | None = None
        self._worker: asyncio.Task[None] | None = None
        self._tasks: set[asyncio.Task[None]] = set()

    @property
    def busy(self) -> bool:
        return bool(self._streams)

    def start(self, rate: int) -> None:
        """Opens a stream after the ones queued, and ends the open one first."""
        self.stop()
        stream = _Stream(rate)
        self._streams.append(stream)
        self._open = stream

        if self._worker is None:
            self._worker = asyncio.create_task(self._run())
            self._tasks.add(self._worker)
            self._worker.add_done_callback(self._tasks.discard)

    def write(self, pcm: bytes) -> None:
        if self._open:
            self._open.chunks.put_nowait(pcm)

    def stop(self) -> None:
        """Ends the open stream. What is queued still plays."""
        if self._open:
            self._open.chunks.put_nowait(None)
            self._open = None

    def abort(self) -> None:
        """Silences at once and drops everything queued, without calling `on_drained`."""
        self._streams.clear()
        self._open = None

        if self._worker:
            self._worker.cancel()
            self._worker = None

    async def close(self) -> None:
        self.abort()
        await asyncio.gather(*self._tasks, return_exceptions=True)

    async def _run(self) -> None:
        while self._streams:
            stream = self._streams[0]
            await self._play(stream)

            if self._open is stream:
                # It failed before its end, so later writes have nowhere to go.
                self._open = None

            self._streams.popleft()

        # Cleared first so that `on_drained` can start a new stream.
        self._worker = None
        try:
            self._on_drained()
        except Exception:
            log.exception("The on_drained callback failed")

    async def _play(self, stream: _Stream) -> None:
        try:
            async with Speaker(stream.rate, self._target) as speaker:
                while (pcm := await stream.chunks.get()) is not None:
                    await speaker.write(pcm)

                await speaker.finish()
        except AudioError as error:
            log.warning("Could not play the reply: %s", error)
        except Exception:
            # The worker must go on, or `busy` stays True and the conversation never ends.
            log.exception("Could not play the reply")
