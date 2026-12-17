"""The `run` command, with fake models and audio against a real WebSocket server."""

import argparse
import asyncio
import json
import signal
import socket
from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from types import TracebackType
from typing import Self

import numpy as np
import pytest
from endpoint_kit import QUIET, SPEECH, FakeVad, frame
from websockets.asyncio.server import ServerConnection, serve
from websockets.exceptions import ConnectionClosed

import lares_satellite.run as run_module
from lares_satellite.audio import AudioError
from lares_satellite.chimes import Chime
from lares_satellite.client import CoreClient, CoreRejected, Handler
from lares_satellite.config import ConfigError, SatelliteConfig
from lares_satellite.vad import Endpointer

TIMEOUT = 10.0
TOKEN = "secret-token"
WELCOME = json.dumps({"type": "welcome", "v": 1, "session_id": "s1"})


def message(**fields: object) -> str:
    return json.dumps({"turn_id": "t1", **fields})


class Fakes:
    """Stands in for the models and the audio, and records what `run` does with them."""

    def __init__(self) -> None:
        self.events: list[str] = []
        self.frames = asyncio.Queue[np.ndarray | Exception]()
        self.connected = asyncio.Event()
        self.window = asyncio.Event()
        self.quiet = asyncio.Event()
        self.listening_chimes = 0
        self.quieted = False
        self.played: list[bytes] = []

    def install(self, monkeypatch: pytest.MonkeyPatch) -> None:
        fakes = self

        class Detector:
            def score(self, samples: np.ndarray) -> float:
                return 0.9 if samples[0] == 2 else 0.0

            def reset(self) -> None:
                pass

        class Microphone:
            def __init__(self, target: str = "") -> None:
                fakes.events.append(f"mic.open {target!r}")

            async def __aenter__(self) -> Self:
                return self

            async def __aexit__(
                self,
                exc_type: type[BaseException] | None,
                exc: BaseException | None,
                traceback: TracebackType | None,
            ) -> None:
                fakes.events.append("mic.exit")

            async def frames(self) -> AsyncIterator[np.ndarray]:
                await fakes.connected.wait()

                while True:
                    item = await fakes.frames.get()
                    if isinstance(item, Exception):
                        raise item

                    yield item

        class Player:
            def __init__(self, target: str, on_drained: Callable[[], None]) -> None:
                self.on_drained = on_drained
                self.busy = False

            def start(self, rate: int) -> None:
                self.busy = True
                fakes.events.append(f"player.start {rate}")

            def write(self, pcm: bytes) -> None:
                fakes.played.append(pcm)

            def stop(self) -> None:
                asyncio.get_running_loop().call_soon(self._drain)

            def abort(self) -> None:
                self.busy = False

            async def close(self) -> None:
                fakes.events.append("player.close")

            def _drain(self) -> None:
                self.busy = False
                self.on_drained()

        class Chimes:
            def __init__(self, target: str, *, enabled: bool) -> None:
                pass

            def play(self, chime: Chime) -> float:
                fakes.events.append(f"chime {chime}")
                if chime == "listening":
                    fakes.listening_chimes += 1
                    if fakes.listening_chimes == 2:
                        fakes.window.set()

                return 0.0

            async def close(self) -> None:
                fakes.events.append("chimes.close")

        class Media:
            def quiet(self) -> None:
                fakes.quieted = True
                fakes.quiet.set()
                fakes.events.append("media.quiet")

            def restore(self) -> None:
                fakes.quieted = False
                fakes.events.append("media.restore")

            async def close(self) -> None:
                if fakes.quieted:
                    self.restore()

                fakes.events.append("media.close")

        class SpyClient(CoreClient):
            async def run(self, handler: Handler) -> None:
                spy = Spy(handler)
                await super().run(spy)

        class Spy:
            def __init__(self, handler: Handler) -> None:
                self.handler = handler
                self.message = handler.message
                self.audio = handler.audio
                self.disconnected = handler.disconnected

            def connected(self) -> None:
                self.handler.connected()
                fakes.connected.set()

        def build_detector(config: SatelliteConfig, cache_dir: Path) -> tuple[Detector, str]:
            fakes.events.append("models")

            return Detector(), "fake head"

        def build_endpointer(config: SatelliteConfig, cache_dir: Path) -> Endpointer:
            return Endpointer(FakeVad(), silence_s=0.3, start_timeout_s=1.0)

        async def check_devices(*names: str) -> None:
            fakes.events.append(f"devices {names}")

        monkeypatch.setattr(run_module, "Microphone", Microphone)
        monkeypatch.setattr(run_module, "Player", Player)
        monkeypatch.setattr(run_module, "Chimes", Chimes)
        monkeypatch.setattr(run_module, "media_for", lambda mode, level: Media())
        monkeypatch.setattr(run_module, "CoreClient", SpyClient)
        monkeypatch.setattr(run_module, "build_detector", build_detector)
        monkeypatch.setattr(run_module, "build_endpointer", build_endpointer)
        monkeypatch.setattr(run_module, "check_devices", check_devices)


@pytest.fixture
def fakes(monkeypatch: pytest.MonkeyPatch) -> Fakes:
    monkeypatch.delenv("LARES_TOKEN", raising=False)
    result = Fakes()
    result.install(monkeypatch)

    return result


@asynccontextmanager
async def serving(
    script: Callable[[ServerConnection], Awaitable[None]],
) -> AsyncGenerator[str]:
    async def handle(ws: ServerConnection) -> None:
        with suppress(ConnectionClosed):
            await script(ws)

    async with serve(handle, "127.0.0.1", 0) as server:
        yield f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"


def arguments(tmp_path: Path, url: str) -> argparse.Namespace:
    (tmp_path / "token").write_text(f"{TOKEN}\n")
    (tmp_path / "satellite.toml").write_text('[core]\ntoken_file = "token"\n')

    return argparse.Namespace(
        config=tmp_path / "satellite.toml",
        threshold=None,
        model=None,
        personal_head=None,
        device=None,
        cache_dir=tmp_path,
        url=url,
    )


async def welcome_only(ws: ServerConnection) -> None:
    await ws.recv()
    await ws.send(WELCOME)
    await ws.wait_closed()


async def test_a_whole_turn(fakes: Fakes, tmp_path: Path) -> None:
    received: list[dict[str, object] | int] = []

    async def core(ws: ServerConnection) -> None:
        received.append(json.loads(await ws.recv()))
        await ws.send(WELCOME)

        async for frame_ in ws:
            if isinstance(frame_, bytes):
                received.append(int(np.frombuffer(frame_, dtype=np.int16)[1]))
                continue

            received.append(json.loads(frame_))
            if json.loads(frame_)["type"] == "wake":
                await ws.send(message(type="turn_state", state="listening"))
            if json.loads(frame_)["type"] == "utterance_end":
                await ws.send(message(type="turn_state", state="thinking"))
                await ws.send(message(type="transcript", text="what time is it"))
                await ws.send(message(type="turn_state", state="replying"))
                await ws.send(message(type="reply_delta", text="It is noon."))
                await ws.send(message(type="audio_start", rate=22050))
                await ws.send(b"pcm")
                await ws.send(message(type="audio_stop"))
                await ws.send(message(type="turn_state", state="done"))

    async with serving(core) as url:
        task = asyncio.create_task(run_module.run(arguments(tmp_path, url)))
        for samples in [
            frame(QUIET, 1),
            frame(QUIET, 2),
            frame(2, 3),
            *(frame(SPEECH, number) for number in range(4, 12)),
            *(frame(QUIET, number) for number in range(12, 24)),
        ]:
            fakes.frames.put_nowait(samples)

        await asyncio.wait_for(fakes.window.wait(), TIMEOUT)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    hello, *rest = received
    assert hello == {
        "type": "hello",
        "v": 1,
        "token": TOKEN,
        "device": socket.gethostname(),
        "capabilities": {
            "text": False,
            "mic": True,
            "speaker": True,
            "screen": False,
            "wake_word": True,
            "echo_cancellation": "none",
        },
    }
    messages = [item for item in rest if isinstance(item, dict)]
    audio = [item for item in rest if isinstance(item, int)]
    assert messages == [
        {"type": "wake", "pre_roll_ms": 240, "wake_word": "hey jarvis"},
        {"type": "utterance_end"},
    ]
    assert audio == list(range(1, len(audio) + 1))
    assert len(audio) >= 7
    assert fakes.played == [b"pcm"]
    assert fakes.events[:2] == ["models", "devices ('', '')"]
    assert fakes.events[-3:] == ["player.close", "chimes.close", "media.close"]
    assert fakes.events.count("media.restore") == 1


async def test_media_comes_back_when_the_command_is_cancelled_mid_conversation(
    fakes: Fakes, tmp_path: Path
) -> None:
    async with serving(welcome_only) as url:
        task = asyncio.create_task(run_module.run(arguments(tmp_path, url)))
        for samples in [frame(QUIET, 1), frame(QUIET, 2), frame(2, 3)]:
            fakes.frames.put_nowait(samples)

        await asyncio.wait_for(fakes.quiet.wait(), TIMEOUT)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    assert not fakes.quieted
    assert fakes.events[-1] == "media.close"


async def test_sigterm_shuts_down_cleanly(fakes: Fakes, tmp_path: Path) -> None:
    async with serving(welcome_only) as url:
        task = asyncio.create_task(run_module.run(arguments(tmp_path, url)))
        await asyncio.wait_for(fakes.connected.wait(), TIMEOUT)

        assert signal.getsignal(signal.SIGTERM) is not signal.SIG_DFL
        signal.raise_signal(signal.SIGTERM)
        await asyncio.wait_for(task, TIMEOUT)

    assert fakes.events[-3:] == ["player.close", "chimes.close", "media.close"]
    assert "mic.exit" in fakes.events


async def test_a_rejected_token_ends_the_command_with_the_core_message(
    fakes: Fakes, tmp_path: Path
) -> None:
    async def reject(ws: ServerConnection) -> None:
        await ws.recv()
        await ws.send(json.dumps({"type": "error", "code": "unauthorized", "message": "No."}))
        await ws.wait_closed()

    async with serving(reject) as url:
        with pytest.raises(CoreRejected, match=r"No\."):
            await asyncio.wait_for(run_module.run(arguments(tmp_path, url)), TIMEOUT)

    assert fakes.events[-3:] == ["player.close", "chimes.close", "media.close"]


async def test_a_microphone_failure_ends_the_command_with_the_audio_error(
    fakes: Fakes, tmp_path: Path
) -> None:
    fakes.frames.put_nowait(AudioError("pw-record exited with code 1"))

    async with serving(welcome_only) as url:
        with pytest.raises(AudioError, match="pw-record exited"):
            await asyncio.wait_for(run_module.run(arguments(tmp_path, url)), TIMEOUT)

    assert "mic.exit" in fakes.events
    assert fakes.events[-1] == "media.close"


async def test_config_and_token_errors_come_before_the_models(fakes: Fakes, tmp_path: Path) -> None:
    args = arguments(tmp_path, "ws://127.0.0.1:1")
    (tmp_path / "token").write_text("\n")

    with pytest.raises(ConfigError, match="empty"):
        await run_module.run(args)

    assert fakes.events == []
