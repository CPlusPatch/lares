import asyncio
import json
import logging
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import asynccontextmanager, suppress

import pytest
from websockets.asyncio.server import ServerConnection, serve
from websockets.exceptions import ConnectionClosed

from lares_satellite.client import CoreClient, CoreRejected
from lares_satellite.protocol import (
    Capabilities,
    CoreMessage,
    Hello,
    TurnState,
    TurnStateName,
    UtteranceEnd,
    Wake,
)

TIMEOUT = 5.0
TOKEN = "secret-token"
HELLO = Hello(
    TOKEN,
    "desk",
    Capabilities(
        text=False, mic=True, speaker=True, screen=False, wake_word=True, echo_cancellation="none"
    ),
)
WELCOME = json.dumps({"type": "welcome", "v": 1, "session_id": "s1"})
THINKING = json.dumps({"type": "turn_state", "turn_id": "t1", "state": "thinking"})
DONE = json.dumps({"type": "turn_state", "turn_id": "t1", "state": "done"})

Script = Callable[[ServerConnection, int], Awaitable[None]]


class Core:
    """A fake core. It reads each hello, then runs `script(connection, number)`."""

    def __init__(self, script: Script) -> None:
        self.script = script
        self.count = 0
        self.hellos = asyncio.Queue[dict[str, object]]()

    async def handle(self, ws: ServerConnection) -> None:
        self.count += 1
        number = self.count
        self.hellos.put_nowait(json.loads(await ws.recv()))

        with suppress(ConnectionClosed):
            await self.script(ws, number)


@asynccontextmanager
async def serving(script: Script) -> AsyncGenerator[tuple[str, Core]]:
    core = Core(script)

    async with serve(core.handle, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]

        yield f"ws://127.0.0.1:{port}", core


class Recorder:
    """A handler that records every call, and can send from `connected`."""

    def __init__(self, on_connected: Callable[[], None] | None = None) -> None:
        self.events = asyncio.Queue[tuple[str, object]]()
        self.on_connected = on_connected

    def connected(self) -> None:
        self.events.put_nowait(("connected", None))
        if self.on_connected:
            self.on_connected()

    def disconnected(self) -> None:
        self.events.put_nowait(("disconnected", None))

    def message(self, message: CoreMessage) -> None:
        self.events.put_nowait(("message", message))

    def audio(self, pcm: bytes) -> None:
        self.events.put_nowait(("audio", pcm))

    async def next(self) -> tuple[str, object]:
        return await asyncio.wait_for(self.events.get(), TIMEOUT)


def make_client(url: str) -> CoreClient:
    return CoreClient(url, HELLO, welcome_timeout_s=0.2, min_backoff_s=0.01, max_backoff_s=0.04)


@asynccontextmanager
async def running(client: CoreClient, handler: Recorder) -> AsyncGenerator[asyncio.Task[None]]:
    task = asyncio.create_task(client.run(handler))

    try:
        yield task
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError, Exception):
            await task


async def hold(ws: ServerConnection, number: int) -> None:
    await ws.send(WELCOME)
    await ws.wait_closed()


async def test_hello_comes_first_and_welcome_is_not_passed_on() -> None:
    async def script(ws: ServerConnection, number: int) -> None:
        await ws.send(WELCOME)
        await ws.send(THINKING)
        await ws.wait_closed()

    async with serving(script) as (url, core):
        recorder = Recorder()

        async with running(make_client(url), recorder):
            assert (await recorder.next())[0] == "connected"
            assert await recorder.next() == (
                "message",
                TurnState("t1", TurnStateName.THINKING),
            )

        hello = await asyncio.wait_for(core.hellos.get(), TIMEOUT)

    assert hello["type"] == "hello"
    assert hello["token"] == TOKEN
    assert hello["device"] == "desk"


async def test_messages_and_audio_keep_their_order_in_both_directions() -> None:
    received = asyncio.Queue[str | bytes]()

    async def script(ws: ServerConnection, number: int) -> None:
        await ws.send(WELCOME)
        await ws.send(THINKING)
        await ws.send(b"one")
        await ws.send(DONE)
        await ws.send(b"two")

        async for frame in ws:
            received.put_nowait(frame)

    async with serving(script) as (url, _):
        client = make_client(url)
        recorder = Recorder()

        async with running(client, recorder):
            assert (await recorder.next())[0] == "connected"
            assert client.connected

            client.send(Wake(pre_roll_ms=100))
            client.send_audio(b"a")
            client.send_audio(b"b")
            client.send(UtteranceEnd())
            client.send_audio(b"c")

            events = [await recorder.next() for _ in range(4)]
            frames = [await asyncio.wait_for(received.get(), TIMEOUT) for _ in range(5)]

    assert events == [
        ("message", TurnState("t1", TurnStateName.THINKING)),
        ("audio", b"one"),
        ("message", TurnState("t1", TurnStateName.DONE)),
        ("audio", b"two"),
    ]
    assert [json.loads(f)["type"] if isinstance(f, str) else f for f in frames] == [
        "wake",
        b"a",
        b"b",
        "utterance_end",
        b"c",
    ]


async def test_large_frames_are_delivered() -> None:
    async def script(ws: ServerConnection, number: int) -> None:
        await ws.send(WELCOME)
        await ws.send(bytes(4 * 1024 * 1024))
        await ws.wait_closed()

    async with serving(script) as (url, _):
        recorder = Recorder()

        async with running(make_client(url), recorder):
            await recorder.next()
            kind, pcm = await recorder.next()

    assert kind == "audio"
    assert isinstance(pcm, bytes)
    assert len(pcm) == 4 * 1024 * 1024


@pytest.mark.parametrize("code", ["unauthorized", "unsupported_version", "bad_message"])
async def test_rejection_stops_the_client_with_the_core_message(code: str) -> None:
    async def script(ws: ServerConnection, number: int) -> None:
        await ws.send(json.dumps({"type": "error", "code": code, "message": "Go away."}))
        await ws.wait_closed()

    async with serving(script) as (url, core):
        recorder = Recorder()

        async with running(make_client(url), recorder) as task:
            with pytest.raises(CoreRejected, match=r"Go away\."):
                await asyncio.wait_for(task, TIMEOUT)

        assert core.count == 1
        assert recorder.events.empty()


async def test_reconnects_after_the_connection_drops() -> None:
    async def script(ws: ServerConnection, number: int) -> None:
        await ws.send(WELCOME)
        if number > 1:
            await ws.wait_closed()

    async with serving(script) as (url, core):
        client = make_client(url)
        recorder = Recorder()

        async with running(client, recorder):
            events = [(await recorder.next())[0] for _ in range(3)]
            assert client.connected

        assert core.count == 2

    assert events == ["connected", "disconnected", "connected"]


async def test_reconnects_when_the_core_never_welcomes() -> None:
    async def script(ws: ServerConnection, number: int) -> None:
        if number == 3:
            await ws.send(WELCOME)

        await ws.wait_closed()

    async with serving(script) as (url, core):
        recorder = Recorder()

        async with running(make_client(url), recorder):
            assert (await recorder.next())[0] == "connected"

        assert core.count == 3


async def test_nothing_queued_on_a_dead_connection_reaches_the_next_one() -> None:
    frames = asyncio.Queue[str | bytes]()

    async def script(ws: ServerConnection, number: int) -> None:
        await ws.send(WELCOME)
        if number == 1:
            return

        async for frame in ws:
            frames.put_nowait(frame)

    async with serving(script) as (url, _):
        client = make_client(url)

        def flood() -> None:
            if not stale_sent:
                stale_sent.append(True)
                client.send(Wake(pre_roll_ms=1))
                client.send_audio(b"stale")

        stale_sent: list[bool] = []
        recorder = Recorder(flood)

        async with running(client, recorder):
            assert [(await recorder.next())[0] for _ in range(3)] == [
                "connected",
                "disconnected",
                "connected",
            ]

            client.send(UtteranceEnd())

            first = await asyncio.wait_for(frames.get(), TIMEOUT)

    assert isinstance(first, str)
    assert json.loads(first) == {"type": "utterance_end"}


async def test_sending_while_not_connected_drops_the_data() -> None:
    client = make_client("ws://127.0.0.1:1")

    client.send(UtteranceEnd())
    client.send_audio(b"x")

    assert not client.connected


async def test_a_message_that_fails_to_decode_is_skipped(caplog: pytest.LogCaptureFixture) -> None:
    async def script(ws: ServerConnection, number: int) -> None:
        await ws.send(WELCOME)
        await ws.send("not json")
        await ws.send('{"type":"nope"}')
        await ws.send('{"type":"turn_state","turn_id":"t1","state":"sleeping"}')
        await ws.send(THINKING)
        await ws.wait_closed()

    async with serving(script) as (url, _):
        recorder = Recorder()

        with caplog.at_level(logging.WARNING, logger="lares_satellite.client"):
            async with running(make_client(url), recorder):
                events = [await recorder.next() for _ in range(2)]

    assert events == [
        ("connected", None),
        ("message", TurnState("t1", TurnStateName.THINKING)),
    ]
    assert len([r for r in caplog.records if "bad message" in r.message]) == 3


@pytest.mark.parametrize("error", [RuntimeError, OSError])
async def test_a_handler_exception_propagates_out_of_run(error: type[Exception]) -> None:
    class Failing(Recorder):
        def message(self, message: CoreMessage) -> None:
            raise error("handler failed")

    async def script(ws: ServerConnection, number: int) -> None:
        await ws.send(WELCOME)
        await ws.send(THINKING)
        await ws.wait_closed()

    async with serving(script) as (url, core):
        recorder = Failing()

        async with running(make_client(url), recorder) as task:
            with pytest.raises(error, match="handler failed"):
                await asyncio.wait_for(task, TIMEOUT)

        assert core.count == 1

    assert [(await recorder.next())[0] for _ in range(2)] == ["connected", "disconnected"]


async def test_cancelling_run_closes_the_socket_and_disconnects() -> None:
    closed = asyncio.Event()

    async def script(ws: ServerConnection, number: int) -> None:
        await ws.send(WELCOME)
        await ws.wait_closed()
        closed.set()

    async with serving(script) as (url, _):
        client = make_client(url)
        recorder = Recorder()

        async with running(client, recorder) as task:
            assert (await recorder.next())[0] == "connected"

            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

            await asyncio.wait_for(closed.wait(), TIMEOUT)

        assert (await recorder.next())[0] == "disconnected"
        assert not client.connected


async def test_failures_log_the_first_at_warning_and_never_the_token(
    caplog: pytest.LogCaptureFixture,
) -> None:
    async def script(ws: ServerConnection, number: int) -> None:
        await ws.send(json.dumps({"type": "error", "code": "internal", "message": "Busy."}))
        await ws.wait_closed()

    async with serving(script) as (url, core):
        with caplog.at_level(logging.DEBUG, logger="lares_satellite.client"):
            async with running(make_client(url), Recorder()):
                while core.count < 4:
                    await asyncio.wait_for(core.hellos.get(), TIMEOUT)

    levels = [record.levelno for record in caplog.records]

    assert levels[0] == logging.WARNING
    assert set(levels[1:3]) == {logging.DEBUG}
    assert TOKEN not in caplog.text
