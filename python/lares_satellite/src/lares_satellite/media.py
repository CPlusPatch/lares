"""Quiets other audio while the user talks to the assistant, and brings it back after."""

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import Literal, Protocol

from lares_satellite import mpris, tools
from lares_satellite.streams import Change, list_streams, plan_restore, set_volumes

log = logging.getLogger(__name__)

FADE_S = 0.5
FADE_STEPS = 8
RESTORE_PROPS = "node.stream.restore-props"


class Media(Protocol):
    def quiet(self) -> None:
        """Starts quieting other audio. Does nothing until `restore` is called."""

    def restore(self) -> None:
        """Brings the audio back. Does nothing if it isn't quieted."""

    async def close(self) -> None:
        """Restores if still quieted, and waits until every pending change is finished."""


class _Quieter:
    """Runs `_engage` and `_disengage` one after another, so the last call wins."""

    def __init__(self) -> None:
        self._wanted = False
        self._engaged = False
        self._closed = False
        self._worker: asyncio.Task[None] | None = None

    def quiet(self) -> None:
        if self._wanted or self._closed:
            return

        self._wanted = True
        self._wake()

    def restore(self) -> None:
        if not self._wanted:
            return

        self._wanted = False
        self._wake()

    async def close(self) -> None:
        self.restore()
        self._closed = True
        if self._worker:
            await asyncio.shield(self._worker)

    async def _engage(self) -> None:
        raise NotImplementedError

    async def _disengage(self) -> None:
        raise NotImplementedError

    def _wake(self) -> None:
        if self._worker is None or self._worker.done():
            self._worker = asyncio.create_task(self._run())

    async def _run(self) -> None:
        while self._wanted != self._engaged:
            if self._wanted:
                # Set first, so a failed engage is still undone.
                self._engaged = True
                await self._guarded(self._engage)
            else:
                await self._guarded(self._disengage)
                self._engaged = False

    @staticmethod
    async def _guarded(step: Callable[[], Awaitable[None]]) -> None:
        try:
            await step()
        except Exception:
            log.exception("Could not change the other audio")


async def _restore_volumes(changes: list[Change]) -> None:
    """Lists every output stream, since a paused one is idle."""
    now = await list_streams(running_only=False)
    if now is None:
        # Better to risk overriding a change by the user than to leave the music silent.
        await set_volumes({change.stream.id: change.stream.volume for change in changes})
        return

    await set_volumes(plan_restore(changes, now))


async def _running_changes() -> list[Change]:
    streams = await list_streams(running_only=True) or []

    return [Change(stream, stream.volume) for stream in streams if stream.volume > 0]


class _Duck(_Quieter):
    def __init__(self, level: float) -> None:
        super().__init__()
        self._level = level
        self._changes: list[Change] = []

    async def _engage(self) -> None:
        self._changes = await _running_changes()
        for change in self._changes:
            change.ours = change.stream.volume * self._level

        await set_volumes({change.stream.id: change.ours for change in self._changes})

    async def _disengage(self) -> None:
        changes, self._changes = self._changes, []
        await _restore_volumes(changes)


class _Fade(_Quieter):
    def __init__(self) -> None:
        super().__init__()
        self._changes: list[Change] = []
        self._setting_was_on = False
        self._paused: list[str] = []

    async def _engage(self) -> None:
        self._changes = await _running_changes()
        if self._changes and await _restore_props_on():
            # WirePlumber would give a browser's next stream the 0 we fade to.
            self._setting_was_on = True
            await _set_restore_props(False)

        await self._ramp()
        if self._wanted:
            self._paused = await mpris.pause_playing()

    async def _disengage(self) -> None:
        changes, self._changes = self._changes, []
        paused, self._paused = self._paused, []
        setting_was_on, self._setting_was_on = self._setting_was_on, False

        await _restore_volumes(changes)
        if setting_was_on:
            await _set_restore_props(True)

        await mpris.resume(paused)

    async def _ramp(self) -> None:
        for step in range(1, FADE_STEPS + 1):
            # A restore during the fade cuts it short.
            if not self._wanted:
                return

            for change in self._changes:
                change.ours = change.stream.volume * (1 - step / FADE_STEPS)

            await set_volumes({change.stream.id: change.ours for change in self._changes})
            if step < FADE_STEPS:
                await asyncio.sleep(FADE_S / FADE_STEPS)


async def _restore_props_on() -> bool:
    output = await tools.run("wpctl", "settings", RESTORE_PROPS)

    return output is not None and any(line.strip() == "Value: true" for line in output.splitlines())


async def _set_restore_props(on: bool) -> None:
    await tools.run("wpctl", "settings", RESTORE_PROPS, "true" if on else "false")


class _Off:
    def quiet(self) -> None:
        pass

    def restore(self) -> None:
        pass

    async def close(self) -> None:
        pass


def media_for(mode: Literal["fade", "duck", "off"], duck_level: float) -> Media:
    match mode:
        case "fade":
            return _Fade()
        case "duck":
            return _Duck(duck_level)
        case "off":
            return _Off()
