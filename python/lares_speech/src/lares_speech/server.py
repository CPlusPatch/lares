"""Wyoming server plumbing, and a handler that answers `Describe` with a fixed `Info`."""

import asyncio
import logging
from collections.abc import Callable

from wyoming.event import Event
from wyoming.info import Describe, Info
from wyoming.server import AsyncEventHandler, AsyncServer

log = logging.getLogger(__name__)


class InfoHandler(AsyncEventHandler):
    def __init__(
        self, info: Info, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        super().__init__(reader, writer)
        self._info = info

    async def handle_event(self, event: Event) -> bool:
        if Describe.is_type(event.type):
            await self.write_event(self._info.event())
        else:
            log.debug("Ignoring %s event", event.type)

        return True


async def serve(
    uri: str, handler: Callable[[asyncio.StreamReader, asyncio.StreamWriter], AsyncEventHandler]
) -> None:
    server = AsyncServer.from_uri(uri)
    log.info("Listening on %s", uri)

    await server.run(handler)
