"""Steps the output volume of the PipeWire node the satellite plays to."""

import asyncio
import json
import logging

from lares_satellite import tools
from lares_satellite.protocol import VolumeChange
from lares_satellite.streams import NODE_TYPE, dig

log = logging.getLogger(__name__)

DEFAULT_SINK = "@DEFAULT_AUDIO_SINK@"
STEP = "10%"
# wpctl goes past 100% without a limit, which distorts.
MAX_VOLUME = "1.0"
SIGNS = {VolumeChange.UP: "+", VolumeChange.DOWN: "-"}


def find_node_id(dump: str, name: str) -> int | None:
    """The id of the node named `name` in `pw-dump` output. Raises `ValueError` if it isn't one."""
    objects = json.loads(dump)
    if not isinstance(objects, list):
        raise ValueError("pw-dump did not print a list")

    for obj in objects:
        node_id = dig(obj, "id")
        if (
            dig(obj, "type") == NODE_TYPE
            and dig(obj, "info", "props", "node.name") == name
            and isinstance(node_id, int)
        ):
            return node_id

    return None


async def _resolve(target: str) -> str | None:
    if not target:
        return DEFAULT_SINK

    output = await tools.run("pw-dump")
    if output is None:
        return None

    try:
        node_id = find_node_id(output, target)
    except ValueError as error:
        log.warning("Could not read pw-dump output: %r", error)
        return None

    if node_id is None:
        log.warning("No PipeWire node named %s to change the volume of", target)
        return None

    return str(node_id)


async def step_volume(target: str, change: VolumeChange) -> None:
    """Raises or lowers the volume of the node named `target` (the default sink if empty)."""
    node = await _resolve(target)
    if node is None:
        return

    await tools.run("wpctl", "set-volume", "-l", MAX_VOLUME, node, f"{STEP}{SIGNS[change]}")


class Volume:
    """Steps the volume in order, in the background."""

    def __init__(self, target: str) -> None:
        self._target = target
        self._lock = asyncio.Lock()
        self._tasks: set[asyncio.Task[None]] = set()

    def step(self, change: VolumeChange) -> None:
        task = asyncio.create_task(self._step(change))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def close(self) -> None:
        for task in self._tasks:
            task.cancel()

        await asyncio.gather(*self._tasks, return_exceptions=True)

    async def _step(self, change: VolumeChange) -> None:
        async with self._lock:
            await step_volume(self._target, change)
