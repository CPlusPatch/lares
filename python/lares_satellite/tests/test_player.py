import asyncio
import logging
import stat
import sys
from collections.abc import Callable
from pathlib import Path

import pytest

from lares_satellite import player as player_module
from lares_satellite.audio import AudioError
from lares_satellite.player import Player


class FakeSpeaker:
    """Records what it is given. `finish` waits for `release`, and fails if `error` is set."""

    def __init__(self, rate: int, target: str) -> None:
        self.rate = rate
        self.target = target
        self.written: list[bytes] = []
        self.finishing = asyncio.Event()
        self.release = asyncio.Event()
        self.aborted = False
        self.completed = False
        self.error: Exception | None = None

    async def __aenter__(self) -> "FakeSpeaker":
        return self

    async def __aexit__(self, *_: object) -> None:
        self.aborted = not self.completed

    async def write(self, pcm: bytes) -> None:
        if self.error:
            raise self.error

        self.written.append(pcm)

    async def finish(self) -> None:
        self.finishing.set()
        await self.release.wait()
        self.completed = True


class Speakers(list[FakeSpeaker]):
    """The speakers made so far. `errors` maps a speaker's index to its failure."""

    def __init__(self) -> None:
        super().__init__()
        self.errors: dict[int, Exception] = {}
        self.auto = False

    async def next(self, index: int) -> FakeSpeaker:
        for _ in range(1000):
            if len(self) > index:
                return self[index]

            await asyncio.sleep(0)

        raise AssertionError(f"speaker {index} never started")


@pytest.fixture
def speakers(monkeypatch: pytest.MonkeyPatch) -> Speakers:
    made = Speakers()

    def make(rate: int, target: str) -> FakeSpeaker:
        speaker = FakeSpeaker(rate, target)
        speaker.error = made.errors.get(len(made))
        if made.auto:
            speaker.release.set()

        made.append(speaker)

        return speaker

    monkeypatch.setattr(player_module, "Speaker", make)

    return made


class Drained:
    def __init__(self) -> None:
        self.count = 0
        self.busy_at_call: list[bool] = []
        self.event = asyncio.Event()
        self.player: Player | None = None
        self.then: Callable[[], None] | None = None

    def __call__(self) -> None:
        assert self.player is not None
        self.count += 1
        self.busy_at_call.append(self.player.busy)
        self.event.set()
        if self.then:
            self.then()


@pytest.fixture
def drained() -> Drained:
    return Drained()


@pytest.fixture
def player(drained: Drained) -> Player:
    made = Player("speakers", drained)
    drained.player = made

    return made


async def test_streams_play_in_order_through_their_own_speakers(
    player: Player, speakers: Speakers, drained: Drained
) -> None:
    speakers.auto = True

    player.start(22050)
    player.write(b"a")
    player.write(b"b")
    player.start(16000)
    player.write(b"c")
    player.stop()
    await asyncio.wait_for(drained.event.wait(), 5)

    assert [(s.rate, s.target, s.written) for s in speakers] == [
        (22050, "speakers", [b"a", b"b"]),
        (16000, "speakers", [b"c"]),
    ]
    assert drained.count == 1
    assert not player.busy


async def test_busy_from_start_until_everything_is_heard(
    player: Player, speakers: Speakers, drained: Drained
) -> None:
    assert not player.busy

    player.start(22050)
    player.write(b"a")
    player.stop()
    first = await speakers.next(0)
    await first.finishing.wait()

    assert player.busy
    assert drained.count == 0

    first.release.set()
    await asyncio.wait_for(drained.event.wait(), 5)

    assert not player.busy
    assert drained.busy_at_call == [False]


async def test_an_open_stream_keeps_the_player_busy_after_its_audio_played(
    player: Player, speakers: Speakers, drained: Drained
) -> None:
    speakers.auto = True
    player.start(22050)
    player.write(b"a")
    first = await speakers.next(0)
    for _ in range(1000):
        if first.written:
            break

        await asyncio.sleep(0)

    assert player.busy
    assert drained.count == 0

    player.stop()
    await asyncio.wait_for(drained.event.wait(), 5)

    assert first.completed


async def test_write_without_an_open_stream_is_ignored_and_stop_is_a_no_op(
    player: Player, speakers: Speakers
) -> None:
    player.write(b"x")
    player.stop()

    assert not player.busy
    assert not speakers


async def test_a_second_start_ends_the_open_stream(
    player: Player, speakers: Speakers, drained: Drained
) -> None:
    speakers.auto = True

    player.start(22050)
    player.write(b"a")
    player.start(22050)
    player.write(b"b")
    player.stop()
    await asyncio.wait_for(drained.event.wait(), 5)

    assert [s.written for s in speakers] == [[b"a"], [b"b"]]


async def test_abort_silences_at_once_and_does_not_report_drained(
    player: Player, speakers: Speakers, drained: Drained
) -> None:
    player.start(22050)
    player.write(b"a")
    player.start(22050)
    player.write(b"b")
    player.stop()
    first = await speakers.next(0)
    await first.finishing.wait()

    player.abort()

    assert not player.busy
    await player.close()
    assert first.aborted
    assert len(speakers) == 1
    assert drained.count == 0


async def test_start_right_after_abort_plays_only_the_new_stream(
    player: Player, speakers: Speakers, drained: Drained
) -> None:
    player.start(22050)
    player.write(b"old")
    player.stop()
    old = await speakers.next(0)
    await old.finishing.wait()

    player.abort()
    player.start(16000)
    player.write(b"new")
    player.stop()
    new = await speakers.next(1)
    await new.finishing.wait()
    new.release.set()
    await asyncio.wait_for(drained.event.wait(), 5)

    assert old.aborted
    assert old.written == [b"old"]
    assert new.written == [b"new"]
    assert drained.count == 1
    assert len(speakers) == 2


async def test_start_in_the_same_tick_as_abort_does_not_sound_the_old_stream(
    player: Player, speakers: Speakers, drained: Drained
) -> None:
    speakers.auto = True

    player.start(22050)
    player.write(b"old")
    player.abort()
    player.start(22050)
    player.write(b"new")
    player.stop()
    await asyncio.wait_for(drained.event.wait(), 5)

    assert [s.written for s in speakers] == [[b"new"]]
    assert drained.count == 1


async def test_abort_without_anything_playing_is_a_no_op(player: Player, drained: Drained) -> None:
    player.abort()

    assert not player.busy
    assert drained.count == 0


@pytest.mark.parametrize("error", [AudioError, RuntimeError])
async def test_a_failed_stream_is_dropped_and_the_next_one_plays(
    player: Player,
    speakers: Speakers,
    drained: Drained,
    caplog: pytest.LogCaptureFixture,
    error: type[Exception],
) -> None:
    speakers.auto = True
    speakers.errors[0] = error("pw-play exited with code 1")

    with caplog.at_level(logging.WARNING):
        player.start(22050)
        player.write(b"a")
        player.stop()
        player.start(22050)
        player.write(b"b")
        player.stop()
        await asyncio.wait_for(drained.event.wait(), 5)

    assert [s.written for s in speakers] == [[], [b"b"]]
    assert "pw-play exited with code 1" in caplog.text
    assert drained.count == 1


async def test_a_failed_open_stream_ignores_later_writes_and_reports_drained(
    player: Player, speakers: Speakers, drained: Drained
) -> None:
    speakers.errors[0] = AudioError("device lost")
    player.start(22050)
    player.write(b"a")
    await asyncio.wait_for(drained.event.wait(), 5)

    player.write(b"b")
    player.stop()

    assert not player.busy
    assert drained.count == 1


async def test_on_drained_may_start_the_next_stream(
    player: Player, speakers: Speakers, drained: Drained
) -> None:
    speakers.auto = True
    again = asyncio.Event()

    def start_again() -> None:
        if drained.count == 1:
            player.start(8000)
            player.write(b"again")
            player.stop()
        else:
            again.set()

    drained.then = start_again
    player.start(22050)
    player.write(b"first")
    player.stop()
    await asyncio.wait_for(again.wait(), 5)

    assert [s.written for s in speakers] == [[b"first"], [b"again"]]
    assert drained.busy_at_call == [False, False]


async def test_a_failing_callback_is_logged_and_the_player_keeps_working(
    speakers: Speakers, caplog: pytest.LogCaptureFixture
) -> None:
    speakers.auto = True
    calls: list[int] = []
    done = asyncio.Event()

    def on_drained() -> None:
        calls.append(1)
        if len(calls) == 1:
            raise RuntimeError("boom")

        done.set()

    player = Player("", on_drained)
    with caplog.at_level(logging.ERROR):
        player.start(22050)
        player.stop()
        for _ in range(1000):
            if calls:
                break

            await asyncio.sleep(0)

    player.start(22050)
    player.stop()
    await asyncio.wait_for(done.wait(), 5)

    assert "on_drained callback failed" in caplog.text


PW_PLAY = """
import os, sys
data = sys.stdin.buffer.read()
with open(os.environ["FAKE_DIR"] + "/audio", "ab") as file:
    file.write(data)
"""


async def test_it_plays_through_pw_play(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, drained: Drained
) -> None:
    (tmp_path / "bin").mkdir()
    (tmp_path / "fake").mkdir()
    script = tmp_path / "bin" / "pw-play"
    script.write_text(f"#!{sys.executable}\n{PW_PLAY}")
    script.chmod(script.stat().st_mode | stat.S_IEXEC)
    monkeypatch.setenv("FAKE_DIR", str(tmp_path / "fake"))
    monkeypatch.setenv("PATH", str(tmp_path / "bin"))
    real = Player("", drained)
    drained.player = real

    real.start(22050)
    real.write(b"\x01\x00" * 10)
    real.stop()
    real.start(22050)
    real.write(b"\x02\x00" * 10)
    real.stop()
    await asyncio.wait_for(drained.event.wait(), 5)

    assert (tmp_path / "fake" / "audio").read_bytes() == b"\x01\x00" * 10 + b"\x02\x00" * 10
    assert not real.busy
