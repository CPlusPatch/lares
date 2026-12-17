import asyncio
import json

import pytest

from lares_satellite import tools
from lares_satellite.protocol import VolumeChange
from lares_satellite.volume import Volume, find_node_id, step_volume

DUMP = json.dumps(
    [
        {"id": 31, "type": "PipeWire:Interface:Device", "info": {"props": {"node.name": "desk"}}},
        {"id": 40, "type": "PipeWire:Interface:Node", "info": {"props": {"node.name": "other"}}},
        {"id": 52, "type": "PipeWire:Interface:Node", "info": {"props": {"node.name": "desk"}}},
        {"type": "PipeWire:Interface:Node"},
    ]
)

Call = tuple[str, ...]


class Tools:
    def __init__(self, dump: str | None = DUMP) -> None:
        self.dump = dump
        self.calls: list[Call] = []

    async def run(self, program: str, *args: str) -> str | None:
        self.calls.append((program, *args))
        await asyncio.sleep(0)

        return self.dump if program == "pw-dump" else ""


@pytest.fixture
def fake(monkeypatch: pytest.MonkeyPatch) -> Tools:
    world = Tools()
    monkeypatch.setattr(tools, "run", world.run)

    return world


def test_find_node_id_returns_the_node_with_the_name() -> None:
    assert find_node_id(DUMP, "desk") == 52


def test_find_node_id_returns_none_when_no_node_has_the_name() -> None:
    assert find_node_id(DUMP, "missing") is None


@pytest.mark.parametrize("dump", ["not json", '{"id": 1}'])
def test_find_node_id_rejects_output_that_is_not_a_list(dump: str) -> None:
    with pytest.raises(ValueError, match=r"."):
        find_node_id(dump, "desk")


async def test_an_empty_target_steps_the_default_sink_without_pw_dump(fake: Tools) -> None:
    await step_volume("", VolumeChange.UP)

    assert fake.calls == [("wpctl", "set-volume", "-l", "1.0", "@DEFAULT_AUDIO_SINK@", "10%+")]


async def test_a_named_target_is_stepped_by_its_node_id(fake: Tools) -> None:
    await step_volume("desk", VolumeChange.DOWN)

    assert fake.calls == [("pw-dump",), ("wpctl", "set-volume", "-l", "1.0", "52", "10%-")]


@pytest.mark.parametrize("dump", [None, "not json", "[]"])
async def test_a_target_that_cannot_be_found_changes_nothing(fake: Tools, dump: str | None) -> None:
    fake.dump = dump

    await step_volume("desk", VolumeChange.UP)

    assert fake.calls == [("pw-dump",)]


async def test_steps_run_one_after_another_in_order(fake: Tools) -> None:
    volume = Volume("desk")

    volume.step(VolumeChange.UP)
    volume.step(VolumeChange.DOWN)
    await asyncio.sleep(0.05)

    assert [call[-1] for call in fake.calls if call[0] == "wpctl"] == ["10%+", "10%-"]
    assert [call[0] for call in fake.calls] == ["pw-dump", "wpctl", "pw-dump", "wpctl"]
    await volume.close()
