"""Other apps' audio output streams in PipeWire, and their volumes."""

import asyncio
import json
import logging
from collections.abc import Iterable, Sequence
from dataclasses import dataclass

from lares_satellite import tools

log = logging.getLogger(__name__)

NODE_TYPE = "PipeWire:Interface:Node"
STREAM_CLASS = "Stream/Output/Audio"
OWN_PREFIX = "lares_"
# Rounding by PipeWire and wpctl moves a volume we set by a little.
TOLERANCE = 0.02


@dataclass(frozen=True)
class Stream:
    id: int
    app: str
    volume: float


@dataclass
class Change:
    """A stream as it was before we changed it, and the volume we last set."""

    stream: Stream
    ours: float


def _dig(value: object, *path: str | int) -> object:
    for key in path:
        if isinstance(key, int):
            value = value[key] if isinstance(value, list) and len(value) > key else None
        else:
            value = value.get(key) if isinstance(value, dict) else None

    return value


def _text(value: object) -> str:
    return value if isinstance(value, str) else ""


def parse_streams(dump: str, *, running_only: bool) -> list[Stream]:
    """Raises `ValueError` when `dump` isn't `pw-dump` output.

    Streams with a `node.link-group` are PipeWire's own loopbacks (an echo canceller's output
    carries everything, our voice included). Volumes are on wpctl's cubic scale.
    """
    objects = json.loads(dump)
    if not isinstance(objects, list):
        raise ValueError("pw-dump did not print a list")

    streams: list[Stream] = []
    for obj in objects:
        props = _dig(obj, "info", "props")
        volume = _dig(obj, "info", "params", "Props", 0, "channelVolumes", 0)
        if (
            _dig(obj, "type") != NODE_TYPE
            or _dig(props, "media.class") != STREAM_CLASS
            or (running_only and _dig(obj, "info", "state") != "running")
            or _text(_dig(props, "node.name")).startswith(OWN_PREFIX)
            or _dig(props, "node.link-group") is not None
            or not isinstance(node_id := _dig(obj, "id"), int)
            or isinstance(volume, bool)
            or not isinstance(volume, int | float)
            or volume < 0
        ):
            continue

        app = (
            _text(_dig(props, "application.process.binary"))
            or _text(_dig(props, "application.name"))
            or _text(_dig(props, "node.name"))
        )
        streams.append(Stream(node_id, app, volume ** (1 / 3)))

    return streams


def plan_restore(changes: Sequence[Change], now: Iterable[Stream]) -> dict[int, float]:
    """The volumes to put back, by stream id.

    A stream still at the volume we set gets its old one. One the user changed is left alone.
    WirePlumber gives an app's next stream its last volume, so a new stream of the same app
    at the volume we set gets the app's old one.
    """
    by_id = {change.stream.id: change for change in changes}
    by_app = {change.stream.app: change for change in changes}
    plan: dict[int, float] = {}

    for stream in now:
        change = by_id.get(stream.id) or by_app.get(stream.app)
        if change and abs(stream.volume - change.ours) <= TOLERANCE:
            plan[stream.id] = change.stream.volume

    return plan


async def list_streams(*, running_only: bool) -> list[Stream] | None:
    """None after a warning when the streams can't be read."""
    output = await tools.run("pw-dump")
    if output is None:
        return None

    try:
        return parse_streams(output, running_only=running_only)
    except ValueError as error:
        log.warning("Could not read pw-dump output: %r", error)
        return None


async def set_volumes(volumes: dict[int, float]) -> None:
    await asyncio.gather(
        *(
            tools.run("wpctl", "set-volume", str(id), f"{volume:.4f}")
            for id, volume in volumes.items()
        )
    )
