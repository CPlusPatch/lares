"""Wyoming server plumbing."""

import asyncio
import logging
from collections.abc import Callable

from wyoming.server import AsyncEventHandler, AsyncServer

log = logging.getLogger(__name__)


async def serve(
    uri: str, handler: Callable[[asyncio.StreamReader, asyncio.StreamWriter], AsyncEventHandler]
) -> None:
    server = AsyncServer.from_uri(uri)
    log.info("Listening on %s", uri)

    await server.run(handler)
