"""Pausing and resuming local media players over MPRIS, with playerctl."""

import asyncio

from lares_satellite import tools

# Players on other devices (the phone, through KDE Connect) aren't ours to pause.
REMOTE_PREFIX = "kdeconnect"
LIST_ARGS = ("-a", "-f", "{{playerInstance}}\t{{status}}", "status")


def playing_players(output: str) -> list[str]:
    """The local players that are playing, from `playerctl` status lines."""
    names: list[str] = []
    for line in output.splitlines():
        name, _, status = line.partition("\t")
        if status.strip() == "Playing" and not name.startswith(REMOTE_PREFIX):
            names.append(name)

    return names


async def pause_playing() -> list[str]:
    """Pauses the local players that are playing and returns their names."""
    # playerctl exits 1 when there are no players, which is normal.
    output = await tools.run("playerctl", *LIST_ARGS, codes=(0, 1))
    names = playing_players(output or "")
    await asyncio.gather(*(tools.run("playerctl", "-p", name, "pause") for name in names))

    return names


async def resume(names: list[str]) -> None:
    """Plays the players that are still paused, so one the user restarted is left alone."""
    await asyncio.gather(*(_resume_one(name) for name in names))


async def _resume_one(name: str) -> None:
    status = await tools.run("playerctl", "-p", name, "status")
    if status is not None and status.strip() == "Paused":
        await tools.run("playerctl", "-p", name, "play")
