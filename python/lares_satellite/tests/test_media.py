import asyncio
import json
import logging
import stat
import sys
from collections.abc import Callable
from pathlib import Path

import pytest

from lares_satellite import media, mpris, tools
from lares_satellite.media import Media, media_for
from lares_satellite.streams import Change, Stream, parse_streams, plan_restore

NODE = "PipeWire:Interface:Node"
STREAM = "Stream/Output/Audio"
Call = tuple[str, ...]


def node(
    id: int,
    app: str = "",
    volume: float = 1.0,
    state: str = "running",
    props: dict[str, object] | None = None,
) -> dict[str, object]:
    """A `pw-dump` entry. `volume` is on wpctl's scale, so the dump holds its cube."""
    return {
        "id": id,
        "type": NODE,
        "info": {
            "state": state,
            "props": {"media.class": STREAM, "application.process.binary": app, **(props or {})},
            "params": {"Props": [{"channelVolumes": [volume**3, volume**3]}]},
        },
    }


def test_parse_streams_reads_running_streams_with_wpctl_volumes() -> None:
    dump = json.dumps([node(7, "firefox", 0.5)])

    [stream] = parse_streams(dump, running_only=True)

    assert (stream.id, stream.app) == (7, "firefox")
    assert stream.volume == pytest.approx(0.5)


def test_parse_streams_skips_what_is_not_ours_to_quiet() -> None:
    dump = json.dumps(
        [
            node(1, "idle-app", state="idle"),
            node(2, "", props={"node.name": "lares_voice"}),
            node(3, "", props={"node.link-group": "echo-cancel"}),
            {**node(4, "sink"), "type": "PipeWire:Interface:Client"},
            {**node(5, "sink"), "info": None},
            {"id": 6, "type": NODE, "info": {"props": {"media.class": "Audio/Sink"}}},
            node(8, "no-volume", props={})
            | {"info": {"state": "running", "props": {"media.class": STREAM}}},
            node(9, "kept"),
        ]
    )

    assert [s.id for s in parse_streams(dump, running_only=True)] == [9]
    assert [s.id for s in parse_streams(dump, running_only=False)] == [1, 9]


def test_parse_streams_names_the_app_by_binary_then_application_then_node() -> None:
    dump = json.dumps(
        [
            node(1, "mpv", props={"application.name": "MPV"}),
            node(2, "", props={"application.name": "Firefox", "node.name": "x"}),
            node(3, "", props={"node.name": "Chromium"}),
        ]
    )

    assert [s.app for s in parse_streams(dump, running_only=True)] == ["mpv", "Firefox", "Chromium"]


@pytest.mark.parametrize("dump", ["not json", "{}"])
def test_parse_streams_rejects_other_output(dump: str) -> None:
    with pytest.raises(ValueError, match=r"."):
        parse_streams(dump, running_only=True)


def test_parse_streams_ignores_malformed_entries() -> None:
    dump = json.dumps([None, 3, [], {"type": NODE, "info": 5}, node(1, "ok")])

    assert [s.id for s in parse_streams(dump, running_only=True)] == [1]


def test_plan_restore_puts_back_streams_still_at_our_volume() -> None:
    changes = [Change(Stream(1, "mpv", 0.8), 0.4)]

    assert plan_restore(changes, [Stream(1, "mpv", 0.41)]) == {1: 0.8}


def test_plan_restore_leaves_a_volume_the_user_changed() -> None:
    changes = [Change(Stream(1, "mpv", 0.8), 0.4)]

    assert plan_restore(changes, [Stream(1, "mpv", 0.6)]) == {}


def test_plan_restore_gives_a_new_stream_of_the_same_app_the_old_volume() -> None:
    changes = [Change(Stream(1, "firefox", 0.8), 0.0)]
    now = [Stream(5, "firefox", 0.0), Stream(6, "mpv", 0.0), Stream(7, "firefox", 0.5)]

    assert plan_restore(changes, now) == {5: 0.8}


def test_plan_restore_skips_vanished_streams() -> None:
    assert plan_restore([Change(Stream(1, "mpv", 0.8), 0.4)], []) == {}


def test_playing_players_skips_remote_and_paused_ones() -> None:
    output = "firefox.i1\tPlaying\nkdeconnect.x\tPlaying\nvlc\tPaused\nmpv\tPlaying\n\n"

    assert mpris.playing_players(output) == ["firefox.i1", "mpv"]


class Desktop:
    """An in-memory stand-in for `tools.run` with pw-dump, wpctl and playerctl."""

    def __init__(self) -> None:
        self.nodes: dict[int, dict[str, object]] = {}
        self.players: dict[str, str] = {}
        self.restore_props = True
        self.calls: list[Call] = []
        self.failing: list[Call] = []
        self.dump_text: str | None = None
        self.hook: Callable[[Call], None] | None = None

    def add(self, id: int, app: str = "", volume: float = 1.0, state: str = "running") -> None:
        self.nodes[id] = node(id, app, volume, state)

    def volume(self, id: int) -> float:
        info = self.nodes[id]["info"]
        assert isinstance(info, dict)

        return info["params"]["Props"][0]["channelVolumes"][0] ** (1 / 3)

    def set_volume(self, id: int, volume: float) -> None:
        info = self.nodes[id]["info"]
        assert isinstance(info, dict)
        info["params"]["Props"][0]["channelVolumes"] = [volume**3, volume**3]

    def count(self, *prefix: str) -> int:
        return sum(call[: len(prefix)] == prefix for call in self.calls)

    def index(self, *prefix: str, last: bool = False) -> int:
        found = [i for i, call in enumerate(self.calls) if call[: len(prefix)] == prefix]

        return found[-1 if last else 0]

    async def run(self, program: str, *args: str, codes: tuple[int, ...] = (0,)) -> str | None:
        call = (program, *args)
        self.calls.append(call)
        if self.hook:
            self.hook(call)

        if any(call[: len(prefix)] == prefix for prefix in self.failing):
            return None

        match call:
            case ("pw-dump",):
                return self.dump_text or json.dumps(list(self.nodes.values()))
            case ("wpctl", "set-volume", id, volume):
                self.set_volume(int(id), float(volume))
            case ("wpctl", "settings", _):
                return f"Value: {str(self.restore_props).lower()}\n"
            case ("wpctl", "settings", _, value):
                self.restore_props = value == "true"
            case ("playerctl", "-a", *_):
                return "".join(f"{name}\t{status}\n" for name, status in self.players.items())
            case ("playerctl", "-p", name, "status"):
                return self.players[name] + "\n"
            case ("playerctl", "-p", name, "pause"):
                self.players[name] = "Paused"
            case ("playerctl", "-p", name, "play"):
                self.players[name] = "Playing"

        return ""

    def volume_calls(self, id: int) -> list[str]:
        return [call[3] for call in self.calls if call[:3] == ("wpctl", "set-volume", str(id))]


@pytest.fixture
def desktop(monkeypatch: pytest.MonkeyPatch) -> Desktop:
    world = Desktop()
    world.add(1, "firefox", 0.8)
    world.add(2, "mpv", 1.0)
    world.nodes[3] = node(3, "", 1.0, props={"node.name": "lares_voice"})
    world.add(4, "spotify", 0.5, state="idle")
    world.add(5, "muted", 0.0)
    world.players = {
        "firefox.instance_1": "Playing",
        "kdeconnect.mpris_x": "Playing",
        "vlc": "Paused",
        "chromium": "Stopped",
    }
    monkeypatch.setattr(tools, "run", world.run)
    monkeypatch.setattr(media, "FADE_S", 0.0)

    return world


async def until(condition: Callable[[], bool]) -> None:
    for _ in range(10_000):
        if condition():
            return

        await asyncio.sleep(0)

    raise AssertionError("the condition never held")


def volumes(desktop: Desktop, *ids: int) -> list[float]:
    return [round(desktop.volume(id), 3) for id in ids]


async def test_fade_ramps_to_zero_then_pauses_players(desktop: Desktop) -> None:
    fade = media_for("fade", 0.3)

    fade.quiet()
    await until(lambda: desktop.players["firefox.instance_1"] == "Paused")

    assert desktop.volume_calls(1) == [f"{0.8 * (1 - k / 8):.4f}" for k in range(1, 9)]
    assert volumes(desktop, 1, 2) == [0.0, 0.0]
    assert volumes(desktop, 3, 4, 5) == [1.0, 0.5, 0.0]
    assert desktop.players == {
        "firefox.instance_1": "Paused",
        "kdeconnect.mpris_x": "Playing",
        "vlc": "Paused",
        "chromium": "Stopped",
    }
    await fade.close()


async def test_fade_turns_the_setting_off_for_the_ramp_and_back_before_players_resume(
    desktop: Desktop,
) -> None:
    fade = media_for("fade", 0.3)

    fade.quiet()
    await until(lambda: desktop.players["firefox.instance_1"] == "Paused")

    assert not desktop.restore_props
    assert desktop.index("wpctl", "settings", media.RESTORE_PROPS, "false") < desktop.index(
        "wpctl", "set-volume"
    )

    fade.restore()
    await fade.close()

    assert desktop.restore_props
    assert volumes(desktop, 1, 2) == [0.8, 1.0]
    assert desktop.players["firefox.instance_1"] == "Playing"
    assert desktop.players["vlc"] == "Paused"
    assert desktop.index("wpctl", "set-volume", "1", last=True) < desktop.index(
        "wpctl", "settings", media.RESTORE_PROPS, "true"
    )
    assert desktop.index("wpctl", "settings", media.RESTORE_PROPS, "true") < desktop.index(
        "playerctl", "-p", "firefox.instance_1", "play"
    )
    assert desktop.count("playerctl", "-p", "kdeconnect.mpris_x") == 0


async def test_fade_leaves_the_setting_alone_when_it_was_off(desktop: Desktop) -> None:
    desktop.restore_props = False
    fade = media_for("fade", 0.3)

    fade.quiet()
    await until(lambda: desktop.players["firefox.instance_1"] == "Paused")
    fade.restore()
    await fade.close()

    assert desktop.count("wpctl", "settings", media.RESTORE_PROPS, "true") == 0
    assert desktop.count("wpctl", "settings", media.RESTORE_PROPS, "false") == 0
    assert not desktop.restore_props


async def test_restore_during_the_fade_cuts_it_short_and_undoes_it(desktop: Desktop) -> None:
    fade = media_for("fade", 0.3)

    def restore_at_the_first_step(call: tuple[str, ...]) -> None:
        if call[:2] == ("wpctl", "set-volume") and desktop.count("wpctl", "set-volume") == 1:
            fade.restore()

    desktop.hook = restore_at_the_first_step
    fade.quiet()
    await until(lambda: desktop.count("wpctl", "set-volume") >= 1)
    await fade.close()

    assert len(desktop.volume_calls(1)) == 2
    assert desktop.volume_calls(1)[-1] == "0.8000"
    assert volumes(desktop, 1, 2) == [0.8, 1.0]
    assert desktop.restore_props
    assert desktop.count("playerctl", "-p") == 0
    assert desktop.players["firefox.instance_1"] == "Playing"


async def test_quiet_during_a_restore_waits_for_it_then_fades_again(desktop: Desktop) -> None:
    fade = media_for("fade", 0.3)
    fade.quiet()
    await until(lambda: desktop.players["firefox.instance_1"] == "Paused")

    def quiet_at_the_first_restored_volume(call: tuple[str, ...]) -> None:
        if call == ("wpctl", "set-volume", "1", "0.8000"):
            fade.quiet()

    desktop.hook = quiet_at_the_first_restored_volume
    fade.restore()
    await until(lambda: desktop.count("playerctl", "-p", "firefox.instance_1", "play") == 1)
    await until(lambda: desktop.players["firefox.instance_1"] == "Paused")

    second_fade = desktop.index("pw-dump", last=True)
    assert second_fade > desktop.index("playerctl", "-p", "firefox.instance_1", "play")
    assert volumes(desktop, 1, 2) == [0.0, 0.0]
    assert not desktop.restore_props

    await fade.close()

    assert volumes(desktop, 1, 2) == [0.8, 1.0]
    assert desktop.restore_props
    assert desktop.players["firefox.instance_1"] == "Playing"


async def test_quiet_and_restore_in_the_same_tick_touch_nothing(desktop: Desktop) -> None:
    fade = media_for("fade", 0.3)

    fade.quiet()
    fade.restore()
    await fade.close()

    assert desktop.calls == []


async def test_quiet_is_idempotent_and_restore_without_quiet_does_nothing(
    desktop: Desktop,
) -> None:
    fade = media_for("fade", 0.3)

    fade.restore()
    fade.quiet()
    fade.quiet()
    await until(lambda: desktop.players["firefox.instance_1"] == "Paused")
    fade.quiet()
    fade.restore()
    fade.restore()
    await fade.close()

    assert desktop.count("pw-dump") == 2
    assert desktop.count("playerctl", "-p", "firefox.instance_1", "pause") == 1
    assert desktop.count("playerctl", "-p", "firefox.instance_1", "play") == 1


async def test_restore_leaves_a_volume_the_user_changed(desktop: Desktop) -> None:
    fade = media_for("fade", 0.3)
    fade.quiet()
    await until(lambda: desktop.players["firefox.instance_1"] == "Paused")

    desktop.set_volume(1, 0.3)
    fade.restore()
    await fade.close()

    assert volumes(desktop, 1, 2) == [0.3, 1.0]


async def test_restore_gives_a_new_idle_stream_of_the_same_app_the_old_volume(
    desktop: Desktop,
) -> None:
    fade = media_for("fade", 0.3)
    fade.quiet()
    await until(lambda: desktop.players["firefox.instance_1"] == "Paused")

    desktop.add(10, "firefox", 0.0, state="idle")
    desktop.add(11, "other", 0.0, state="idle")
    fade.restore()
    await fade.close()

    assert volumes(desktop, 10, 11) == [0.8, 0.0]


async def test_a_player_the_user_restarted_is_not_played_again(desktop: Desktop) -> None:
    fade = media_for("fade", 0.3)
    fade.quiet()
    await until(lambda: desktop.players["firefox.instance_1"] == "Paused")

    desktop.players["firefox.instance_1"] = "Playing"
    fade.restore()
    await fade.close()

    assert desktop.count("playerctl", "-p", "firefox.instance_1", "play") == 0


async def test_no_players_is_fine(desktop: Desktop) -> None:
    desktop.players = {}
    fade = media_for("fade", 0.3)

    fade.quiet()
    await until(lambda: desktop.count("playerctl", "-a") == 1)
    fade.restore()
    await fade.close()

    assert volumes(desktop, 1, 2) == [0.8, 1.0]
    assert desktop.count("playerctl", "-p") == 0


async def test_a_failing_setting_read_still_fades_and_restores(desktop: Desktop) -> None:
    desktop.failing = [("wpctl", "settings", media.RESTORE_PROPS)]
    fade = media_for("fade", 0.3)

    fade.quiet()
    await until(lambda: desktop.players["firefox.instance_1"] == "Paused")
    fade.restore()
    await fade.close()

    assert volumes(desktop, 1, 2) == [0.8, 1.0]
    assert desktop.players["firefox.instance_1"] == "Playing"


async def test_a_failing_stream_list_does_not_stop_the_players_from_pausing_and_resuming(
    desktop: Desktop,
) -> None:
    desktop.failing = [("pw-dump",)]
    fade = media_for("fade", 0.3)

    fade.quiet()
    await until(lambda: desktop.players["firefox.instance_1"] == "Paused")
    fade.restore()
    await fade.close()

    assert desktop.players["firefox.instance_1"] == "Playing"
    assert desktop.count("wpctl") == 0


async def test_unreadable_pw_dump_output_is_logged_and_skipped(
    desktop: Desktop, caplog: pytest.LogCaptureFixture
) -> None:
    desktop.dump_text = "not json"
    fade = media_for("fade", 0.3)

    with caplog.at_level(logging.WARNING):
        fade.quiet()
        await until(lambda: desktop.players["firefox.instance_1"] == "Paused")
        fade.restore()
        await fade.close()

    assert "Could not read pw-dump output" in caplog.text
    assert desktop.players["firefox.instance_1"] == "Playing"


async def test_restore_sets_the_old_volumes_when_the_stream_list_fails_then(
    desktop: Desktop,
) -> None:
    fade = media_for("fade", 0.3)
    fade.quiet()
    await until(lambda: desktop.players["firefox.instance_1"] == "Paused")

    desktop.failing = [("pw-dump",)]
    fade.restore()
    await fade.close()

    assert volumes(desktop, 1, 2) == [0.8, 1.0]
    assert desktop.restore_props


async def test_a_failing_volume_change_does_not_stop_the_rest_from_being_restored(
    desktop: Desktop,
) -> None:
    desktop.failing = [("wpctl", "set-volume", "1")]
    fade = media_for("fade", 0.3)

    fade.quiet()
    await until(lambda: desktop.players["firefox.instance_1"] == "Paused")
    fade.restore()
    await fade.close()

    assert volumes(desktop, 1, 2) == [0.8, 1.0]
    assert desktop.restore_props
    assert desktop.players["firefox.instance_1"] == "Playing"


async def test_an_unexpected_error_while_fading_is_logged_and_still_undone(
    desktop: Desktop, caplog: pytest.LogCaptureFixture
) -> None:
    def explode_once(call: tuple[str, ...]) -> None:
        if call[:2] == ("wpctl", "set-volume") and desktop.count("wpctl", "set-volume") == 1:
            raise RuntimeError("boom")

    desktop.hook = explode_once
    fade = media_for("fade", 0.3)

    with caplog.at_level(logging.ERROR):
        fade.quiet()
        fade.restore()
        fade.quiet()
        await until(lambda: "boom" in caplog.text)
        await fade.close()

    assert desktop.restore_props
    assert volumes(desktop, 1, 2) == [0.8, 1.0]


async def test_close_restores_and_ignores_later_quiet_calls(desktop: Desktop) -> None:
    fade = media_for("fade", 0.3)
    fade.quiet()
    await until(lambda: desktop.players["firefox.instance_1"] == "Paused")

    await fade.close()
    calls = len(desktop.calls)
    fade.quiet()
    await fade.close()

    assert volumes(desktop, 1, 2) == [0.8, 1.0]
    assert desktop.restore_props
    assert len(desktop.calls) == calls


async def test_close_without_quiet_does_nothing(desktop: Desktop) -> None:
    await media_for("fade", 0.3).close()
    await media_for("duck", 0.3).close()

    assert desktop.calls == []


async def test_duck_lowers_running_streams_and_restores_them(desktop: Desktop) -> None:
    duck = media_for("duck", 0.25)

    duck.quiet()
    await until(lambda: desktop.count("wpctl", "set-volume") == 2)

    assert volumes(desktop, 1, 2) == [0.2, 0.25]
    assert volumes(desktop, 3, 4, 5) == [1.0, 0.5, 0.0]
    assert desktop.count("wpctl", "settings") == 0
    assert desktop.count("playerctl") == 0

    duck.restore()
    await duck.close()

    assert volumes(desktop, 1, 2) == [0.8, 1.0]


async def test_duck_leaves_a_volume_the_user_changed(desktop: Desktop) -> None:
    duck = media_for("duck", 0.25)
    duck.quiet()
    await until(lambda: desktop.count("wpctl", "set-volume") == 2)

    desktop.set_volume(2, 0.6)
    await duck.close()

    assert volumes(desktop, 1, 2) == [0.8, 0.6]


async def test_off_does_nothing(desktop: Desktop) -> None:
    off = media_for("off", 0.3)

    off.quiet()
    off.restore()
    await off.close()

    assert desktop.calls == []


FAKE_TOOL = """
import json, os, sys
path = os.environ["FAKE_DIR"] + "/state.json"
state = json.load(open(path))
name, args = os.path.basename(sys.argv[0]), sys.argv[1:]
players = state["players"]
if name == "pw-dump":
    print(json.dumps(state["dump"]))
elif args[:1] == ["set-volume"]:
    for entry in state["dump"]:
        if str(entry["id"]) == args[1]:
            entry["info"]["params"]["Props"][0]["channelVolumes"] = [float(args[2]) ** 3] * 2
elif name == "wpctl" and len(args) == 2:
    print("Value: " + state["setting"])
elif name == "wpctl":
    state["setting"] = args[2]
elif args[-1] == "status" and args[0] == "-a":
    print("".join(f"{k}\\t{v}\\n" for k, v in players.items()), end="")
elif args[-1] == "status":
    print(players[args[1]])
elif args[-1] in ("pause", "play"):
    players[args[1]] = {"pause": "Paused", "play": "Playing"}[args[-1]]
json.dump(state, open(path, "w"))
"""


async def test_fade_through_the_real_tools(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    (tmp_path / "bin").mkdir()
    (tmp_path / "fake").mkdir()
    for name in ("pw-dump", "wpctl", "playerctl"):
        script = tmp_path / "bin" / name
        script.write_text(f"#!{sys.executable}\n{FAKE_TOOL}")
        script.chmod(script.stat().st_mode | stat.S_IEXEC)

    state = tmp_path / "fake" / "state.json"
    state.write_text(
        json.dumps(
            {
                "dump": [node(1, "firefox", 0.8)],
                "players": {"firefox.i1": "Playing"},
                "setting": "true",
            }
        )
    )
    monkeypatch.setenv("FAKE_DIR", str(tmp_path / "fake"))
    monkeypatch.setenv("PATH", str(tmp_path / "bin"))
    monkeypatch.setattr(media, "FADE_S", 0.0)
    paused = asyncio.Event()
    real_run = tools.run

    async def spy(program: str, *args: str, codes: tuple[int, ...] = (0,)) -> str | None:
        result = await real_run(program, *args, codes=codes)
        if args[-1:] == ("pause",):
            paused.set()

        return result

    monkeypatch.setattr(tools, "run", spy)
    fade: Media = media_for("fade", 0.3)

    fade.quiet()
    await asyncio.wait_for(paused.wait(), 10)

    quiet = json.loads(state.read_text())
    assert quiet["setting"] == "false"
    assert quiet["dump"][0]["info"]["params"]["Props"][0]["channelVolumes"][0] == 0

    await fade.close()

    back = json.loads(state.read_text())
    assert back["setting"] == "true"
    assert back["players"] == {"firefox.i1": "Playing"}
    assert back["dump"][0]["info"]["params"]["Props"][0]["channelVolumes"][0] == pytest.approx(
        0.512
    )
