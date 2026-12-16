"""Runs the desktop's command line tools (wpctl, pw-dump, playerctl) without ever raising."""

import asyncio
import logging
from contextlib import suppress

log = logging.getLogger(__name__)

TIMEOUT_S = 2.0
STDERR_KEEP = 200


async def run(program: str, *args: str, codes: tuple[int, ...] = (0,)) -> str | None:
    """Returns stdout, or None after a warning when the tool is missing, fails or hangs."""
    try:
        process = await asyncio.create_subprocess_exec(
            program,
            *args,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=True,
        )
    except OSError as error:
        log.warning("Could not run %s: %s", program, error)
        return None

    try:
        async with asyncio.timeout(TIMEOUT_S):
            stdout, stderr = await process.communicate()
    except TimeoutError:
        log.warning("%s did not finish within %s s", program, TIMEOUT_S)
        return None
    finally:
        if process.returncode is None:
            with suppress(ProcessLookupError):
                process.kill()

            await process.wait()

    if process.returncode not in codes:
        detail = stderr.decode(errors="replace").strip()[-STDERR_KEEP:]
        log.warning("%s exited with code %s: %s", program, process.returncode, detail)
        return None

    return stdout.decode(errors="replace")
