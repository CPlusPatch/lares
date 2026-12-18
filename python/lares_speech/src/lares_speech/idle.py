"""A model that loads on first use and unloads when idle."""

import asyncio
import logging
import time
from collections.abc import Callable

log = logging.getLogger(__name__)


class IdleModel[T]:
    """Loads a model on first use and drops it after `unload_after` idle seconds (0 = never)."""

    def __init__(self, load: Callable[[], T], unload_after: float) -> None:
        self._load = load
        self._unload_after = unload_after
        self._model: T | None = None
        self._in_use = 0
        self._load_lock = asyncio.Lock()
        self._timer: asyncio.TimerHandle | None = None
        self._tasks: set[asyncio.Task[object]] = set()

    @property
    def loaded(self) -> bool:
        return self._model is not None

    async def run[R](self, fn: Callable[[T], R]) -> R:
        # Shielded so a cancelled caller doesn't mark the model idle while its thread still runs.
        task = asyncio.create_task(self._run(fn))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

        return await asyncio.shield(task)

    def preload(self) -> None:
        """Loads the model in the background if it isn't loaded, then idles as after a run."""
        task = asyncio.create_task(self._preload())
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _preload(self) -> None:
        try:
            await self._run(lambda _model: None)
        except Exception:
            log.exception("Preloading the model failed")

    async def _run[R](self, fn: Callable[[T], R]) -> R:
        self._in_use += 1
        self._cancel_timer()

        try:
            async with self._load_lock:
                if self._model is None:
                    started = time.monotonic()
                    self._model = await asyncio.to_thread(self._load)
                    log.info("Loaded model in %.1f s", time.monotonic() - started)
                model = self._model

            return await asyncio.to_thread(fn, model)
        finally:
            self._in_use -= 1
            if self._in_use == 0 and self._unload_after > 0:
                self._timer = asyncio.get_running_loop().call_later(
                    self._unload_after, self._unload
                )

    def _cancel_timer(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None

    def _unload(self) -> None:
        self._timer = None
        self._model = None
        log.info("Unloaded model after %.0f s idle", self._unload_after)
