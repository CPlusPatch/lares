"""The WebSocket connection to the core: hello, welcome, reconnects and ordered delivery."""

import asyncio
import logging
from typing import Protocol

from websockets.asyncio.client import ClientConnection, connect
from websockets.exceptions import ConnectionClosed, WebSocketException

from lares_satellite.protocol import (
    CoreMessage,
    EndpointMessage,
    ErrorCode,
    ErrorMessage,
    Hello,
    ProtocolError,
    Welcome,
    decode,
    encode,
)

log = logging.getLogger(__name__)

MAX_SIZE = 16 * 1024 * 1024
REJECTIONS = (ErrorCode.UNAUTHORIZED, ErrorCode.UNSUPPORTED_VERSION, ErrorCode.BAD_MESSAGE)
# TimeoutError is an OSError.
CONNECTION_ERRORS = (OSError, WebSocketException, ProtocolError)


class CoreRejected(Exception):
    """The core refused the hello, so retrying would fail the same way."""


class Handler(Protocol):
    def connected(self) -> None: ...

    def disconnected(self) -> None: ...

    def message(self, message: CoreMessage) -> None: ...

    def audio(self, pcm: bytes) -> None: ...


class CoreClient:
    def __init__(
        self,
        url: str,
        hello: Hello,
        *,
        welcome_timeout_s: float = 10.0,
        min_backoff_s: float = 1.0,
        max_backoff_s: float = 30.0,
    ) -> None:
        self._url = url
        self._hello = hello
        self._welcome_timeout_s = welcome_timeout_s
        self._min_backoff_s = min_backoff_s
        self._max_backoff_s = max_backoff_s
        # Each connection gets its own queue, so nothing queued on one reaches the next.
        self._outbox: asyncio.Queue[str | bytes] | None = None

    @property
    def connected(self) -> bool:
        return self._outbox is not None

    def send(self, message: EndpointMessage) -> None:
        """Queues `message` for the core, or drops it when not connected."""
        if self._outbox is not None:
            self._outbox.put_nowait(encode(message))

    def send_audio(self, pcm: bytes) -> None:
        """Queues a binary frame after anything sent before it, or drops it when not connected."""
        if self._outbox is not None:
            self._outbox.put_nowait(pcm)

    async def run(self, handler: Handler) -> None:
        """Connects and reconnects until cancelled, or until the core rejects the hello."""
        delay = self._min_backoff_s
        failed = False

        while True:
            welcomed = await self._serve(handler, quiet=failed)
            failed = not welcomed
            if welcomed:
                delay = self._min_backoff_s

            await asyncio.sleep(delay)
            delay = min(delay * 2, self._max_backoff_s)

    async def _serve(self, handler: Handler, *, quiet: bool) -> bool:
        """Runs one connection and returns whether the core welcomed it."""
        try:
            ws = await connect(self._url, max_size=MAX_SIZE)
        except CONNECTION_ERRORS as error:
            self._log_failure(error, quiet)

            return False

        try:
            try:
                welcome = await self._handshake(ws)
            except CONNECTION_ERRORS as error:
                self._log_failure(error, quiet)

                return False

            log.info("Connected to the core at %s (session %s)", self._url, welcome.session_id)
            await self._converse(ws, handler)

            return True
        finally:
            await ws.close()

    def _log_failure(self, error: Exception, quiet: bool) -> None:
        level = logging.DEBUG if quiet else logging.WARNING
        log.log(level, "Could not connect to the core at %s: %s", self._url, error)

    async def _handshake(self, ws: ClientConnection) -> Welcome:
        await ws.send(encode(self._hello))
        async with asyncio.timeout(self._welcome_timeout_s):
            frame = await ws.recv()

        if isinstance(frame, bytes):
            raise ProtocolError("binary frame before welcome")

        message = decode(frame)
        if isinstance(message, Welcome):
            return message

        if isinstance(message, ErrorMessage):
            if message.code in REJECTIONS:
                raise CoreRejected(message.message)

            raise ProtocolError(f"{message.code}: {message.message}")

        raise ProtocolError(f"{message.type} before welcome")

    async def _converse(self, ws: ClientConnection, handler: Handler) -> None:
        outbox = asyncio.Queue[str | bytes]()
        self._outbox = outbox
        sender = asyncio.create_task(_pump(ws, outbox))

        try:
            handler.connected()

            while True:
                try:
                    frame = await ws.recv()
                except ConnectionClosed as error:
                    log.warning("Lost the connection to the core: %s", error)

                    return

                if isinstance(frame, bytes):
                    handler.audio(frame)
                else:
                    _deliver(frame, handler)
        finally:
            self._outbox = None
            sender.cancel()
            handler.disconnected()


async def _pump(ws: ClientConnection, outbox: asyncio.Queue[str | bytes]) -> None:
    try:
        while True:
            await ws.send(await outbox.get())
    except ConnectionClosed:
        return


def _deliver(text: str, handler: Handler) -> None:
    try:
        message = decode(text)
    except ProtocolError as error:
        log.warning("Ignored a bad message from the core: %s", error)

        return

    handler.message(message)
