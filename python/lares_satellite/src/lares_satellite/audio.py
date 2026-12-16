"""Microphone and speaker through PipeWire's command line tools.

PortAudio can't target PipeWire nodes by name, and echo-cancel sources are nodes.
"""

import asyncio
import json
from collections.abc import AsyncIterator
from contextlib import suppress
from types import TracebackType
from typing import Self

import numpy as np

SAMPLE_RATE = 16000
FRAME_SAMPLES = 1280
FRAME_S = FRAME_SAMPLES / SAMPLE_RATE
FRAME_BYTES = FRAME_SAMPLES * 2
STDERR_KEEP = 500
NODE_TYPE = "PipeWire:Interface:Node"


class AudioError(Exception):
    pass


class _Child:
    """A subprocess whose stderr is always drained and kept (the last bytes), so it can't block."""

    def __init__(self, program: str, process: asyncio.subprocess.Process) -> None:
        self.program = program
        self.process = process
        self._stderr = bytearray()
        self._drain = asyncio.create_task(self._read_stderr())

    @classmethod
    async def start(cls, program: str, args: list[str], *, stdin: bool, stdout: bool) -> Self:
        try:
            process = await asyncio.create_subprocess_exec(
                program,
                *args,
                stdin=asyncio.subprocess.PIPE if stdin else asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE if stdout else asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
                # Ctrl+C in the terminal must not kill the child before we stop it.
                start_new_session=True,
            )
        except OSError as error:
            raise AudioError(f"Could not run {program}: {error}") from error

        return cls(program, process)

    async def _read_stderr(self) -> None:
        assert self.process.stderr is not None

        while chunk := await self.process.stderr.read(4096):
            self._stderr += chunk
            del self._stderr[:-STDERR_KEEP]

    async def wait(self) -> int:
        code = await self.process.wait()
        await self._drain

        return code

    async def exited(self) -> AudioError:
        code = await self.wait()
        detail = self._stderr.decode(errors="replace").strip()

        return AudioError(
            f"{self.program} exited with code {code}" + (f": {detail}" if detail else "")
        )

    async def stop(self) -> None:
        if self.process.returncode is None:
            with suppress(ProcessLookupError):
                self.process.kill()

        await self.wait()


class Microphone:
    """Captures 16 kHz mono audio from the default source or the node named `target`."""

    def __init__(self, target: str = "") -> None:
        self._target = target
        self._child: _Child | None = None

    async def __aenter__(self) -> Self:
        args = [
            *("--raw", "--rate", str(SAMPLE_RATE), "--channels", "1", "--format", "s16"),
            *("--latency", "40ms", "--media-role", "Communication"),
            *("-P", '{ "node.name": "lares_capture", "node.description": "Lares mic" }'),
            *(["--target", self._target] if self._target else []),
            "-",
        ]
        self._child = await _Child.start("pw-record", args, stdin=False, stdout=True)

        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        if self._child:
            await self._child.stop()

    async def frames(self) -> AsyncIterator[np.ndarray]:
        """Yields 80 ms frames of int16 samples until pw-record exits, which raises `AudioError`."""
        assert self._child is not None and self._child.process.stdout is not None

        while True:
            try:
                data = await self._child.process.stdout.readexactly(FRAME_BYTES)
            except asyncio.IncompleteReadError:
                raise await self._child.exited() from None

            yield np.frombuffer(data, dtype=np.int16)


class Speaker:
    """Plays one stream of raw 16-bit mono PCM at `rate` Hz on the default sink or `target`."""

    def __init__(self, rate: int, target: str = "") -> None:
        self._rate = rate
        self._target = target
        self._child: _Child | None = None
        self._aborted = False

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        await self.abort()

    async def write(self, pcm: bytes) -> None:
        """Queues audio, waiting while pw-play's pipe is full. Does nothing after `abort`."""
        if self._aborted:
            return

        if self._child is None:
            self._child = await self._start()
            if self._aborted:
                await self._child.stop()
                return

        stdin = self._child.process.stdin
        assert stdin is not None

        try:
            stdin.write(pcm)
            await stdin.drain()
        except (BrokenPipeError, ConnectionResetError):
            if self._aborted:
                return

            raise await self._child.exited() from None

    async def finish(self) -> None:
        """Waits until everything written has been played."""
        if self._child is None or self._aborted:
            return

        stdin = self._child.process.stdin
        assert stdin is not None

        try:
            stdin.close()
            if await self._child.wait() != 0 and not self._aborted:
                raise await self._child.exited()
        finally:
            await self.abort()

    async def abort(self) -> None:
        """Stops playing at once and drops the audio still buffered."""
        self._aborted = True
        if self._child:
            await self._child.stop()

    async def _start(self) -> _Child:
        args = [
            *("--raw", "--rate", str(self._rate), "--channels", "1", "--format", "s16"),
            *("--latency", "50ms", "--media-role", "Assistant"),
            *("-P", '{ "node.name": "lares_voice" }'),
            *(["--target", self._target] if self._target else []),
            "-",
        ]

        return await _Child.start("pw-play", args, stdin=True, stdout=False)


async def check_devices(*names: str) -> None:
    """Raises `AudioError` for any named PipeWire node that doesn't exist.

    pw-record and pw-play fall back to the default device when `--target` doesn't match.
    """
    wanted = [name for name in names if name]
    if not wanted:
        return

    child = await _Child.start("pw-dump", [], stdin=False, stdout=True)
    try:
        assert child.process.stdout is not None
        output = await child.process.stdout.read()
        if await child.wait() != 0:
            raise await child.exited()
    finally:
        await child.stop()

    try:
        existing = {
            ((obj.get("info") or {}).get("props") or {}).get("node.name")
            for obj in json.loads(output)
            if obj.get("type") == NODE_TYPE
        }
    except (ValueError, AttributeError, TypeError) as error:
        raise AudioError(f"Could not read pw-dump output: {error!r}") from error

    missing = [name for name in wanted if name not in existing]
    if missing:
        raise AudioError(
            f"PipeWire has no node named {', '.join(map(repr, missing))}. "
            "List them with: pw-dump | grep node.name"
        )
