"""The `run` command: holds voice conversations with the core."""

import argparse
import asyncio
import logging
import os
import signal
import socket
from contextlib import AsyncExitStack

from lares_satellite.audio import Microphone, check_devices
from lares_satellite.chimes import Chimes
from lares_satellite.client import CoreClient
from lares_satellite.config import load_token
from lares_satellite.endpoint import Endpoint
from lares_satellite.media import media_for
from lares_satellite.player import Player
from lares_satellite.protocol import Capabilities, Hello
from lares_satellite.setup import build_detector, build_endpointer, resolve_config
from lares_satellite.volume import Volume

log = logging.getLogger(__name__)


class Terminated(Exception):
    """SIGTERM arrived."""


async def run(args: argparse.Namespace) -> None:
    config = resolve_config(args)
    token = load_token(config.core, os.environ)
    detector, head_name = build_detector(config, args.cache_dir)
    endpointer = build_endpointer(config, args.cache_dir)
    audio = config.audio
    await check_devices(audio.capture_device, audio.playback_device)

    capabilities = Capabilities(
        text=False,
        mic=True,
        speaker=True,
        screen=False,
        wake_word=True,
        echo_cancellation=audio.echo_cancellation,
    )
    url = args.url or config.core.url
    client = CoreClient(url, Hello(token, config.core.device or socket.gethostname(), capabilities))
    media = media_for(config.media.on_wake, config.media.duck_level)
    chimes = Chimes(audio.playback_device, enabled=audio.chimes)
    volume = Volume(audio.playback_device)

    def drained() -> None:
        endpoint.drained()

    player = Player(audio.playback_device, drained)
    endpoint = Endpoint(
        config,
        core=client,
        player=player,
        chimes=chimes,
        volume=volume,
        media=media,
        detector=detector,
        endpointer=endpointer,
    )

    # Closed in reverse order, so media comes back last, even if the others fail.
    async with AsyncExitStack() as cleanup:
        cleanup.push_async_callback(media.close)
        cleanup.push_async_callback(chimes.close)
        cleanup.push_async_callback(volume.close)
        cleanup.push_async_callback(player.close)

        log.info("Listening for %s at %g, talking to %s", head_name, config.wake.threshold, url)
        await serve(client, endpoint, audio.capture_device)


async def serve(client: CoreClient, endpoint: Endpoint, capture_device: str) -> None:
    """Runs until the microphone or the connection fails, or SIGTERM arrives."""
    try:
        async with asyncio.TaskGroup() as group:
            group.create_task(wait_for_sigterm())
            group.create_task(listen_to_microphone(endpoint, capture_device))
            group.create_task(client.run(endpoint))
    except ExceptionGroup as failure:
        errors = [error for error in failure.exceptions if not isinstance(error, Terminated)]
        if errors:
            raise errors[0] from None


async def listen_to_microphone(endpoint: Endpoint, device: str) -> None:
    async with Microphone(device) as microphone:
        async for frame in microphone.frames():
            endpoint.frame(frame)


async def wait_for_sigterm() -> None:
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGTERM, stop.set)

    try:
        await stop.wait()
    finally:
        loop.remove_signal_handler(signal.SIGTERM)

    raise Terminated
