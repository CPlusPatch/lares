import asyncio
import time

import pytest

from lares_speech.idle import IdleModel


class Loader:
    def __init__(self) -> None:
        self.loads = 0

    def __call__(self) -> str:
        self.loads += 1

        return "model"


async def test_model_unloads_when_idle_and_loads_again_on_next_call() -> None:
    loader = Loader()
    model = IdleModel(loader, 0.05)

    await model.run(len)
    assert loader.loads == 1

    await asyncio.sleep(0.3)
    assert not model.loaded
    await model.run(len)

    assert loader.loads == 2


async def test_model_stays_loaded_when_unload_after_is_zero() -> None:
    loader = Loader()
    model = IdleModel(loader, 0)

    await model.run(len)
    await asyncio.sleep(0.2)
    await model.run(len)

    assert model.loaded
    assert loader.loads == 1


async def test_concurrent_calls_load_the_model_once() -> None:
    loader = Loader()
    model = IdleModel(loader, 0)

    await asyncio.gather(*(model.run(len) for _ in range(4)))

    assert loader.loads == 1


async def test_model_is_not_unloaded_while_another_call_runs() -> None:
    loader = Loader()
    model = IdleModel(loader, 0.05)

    def long_call(value: str) -> bool:
        time.sleep(0.3)

        return model.loaded

    long_task = asyncio.create_task(model.run(long_call))
    await asyncio.sleep(0.05)
    await model.run(len)
    assert await long_task
    assert loader.loads == 1


async def test_cancelled_call_keeps_the_model_until_the_work_ends() -> None:
    loader = Loader()
    model = IdleModel(loader, 0.1)

    def slow(value: str) -> None:
        time.sleep(0.3)

    task = asyncio.create_task(model.run(slow))
    await asyncio.sleep(0.1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    await asyncio.sleep(0.15)
    assert model.loaded

    await asyncio.sleep(0.35)
    assert not model.loaded
