import asyncio
import json
import os
import stat
import sys
import textwrap
from pathlib import Path

import numpy as np
import pytest

from lares_satellite.audio import AudioError, Microphone, Speaker, check_devices

PRELUDE = """
import json, os, sys, time
directory = os.environ["FAKE_DIR"]
with open(directory + "/pid", "w") as file:
    file.write(str(os.getpid()))
with open(directory + "/args", "w") as file:
    json.dump(sys.argv[1:], file)
mode = os.environ.get("FAKE_MODE", "")
"""

PW_RECORD = """
out = sys.stdout.buffer
frame = lambda value: value.to_bytes(2, "little") * 1280
if mode == "frames":
    out.write(frame(1) + frame(2))
    out.flush()
    time.sleep(60)
if mode == "exit":
    sys.stderr.write("x" * 500_000 + "no such node\\n")
    out.write(frame(1)[:1000])
    out.flush()
    sys.exit(3)
"""

PW_PLAY = """
stdin = sys.stdin.buffer
if mode == "block":
    time.sleep(60)
if mode == "die":
    stdin.read(10)
    sys.stderr.write("device lost\\n")
    sys.exit(4)
data = stdin.read()
with open(directory + "/audio", "wb") as file:
    file.write(data)
if mode == "slow":
    time.sleep(60)
if mode == "fail":
    sys.stderr.write("cannot play\\n")
    sys.exit(1)
time.sleep(0.05)
with open(directory + "/played", "w") as file:
    file.write("done")
"""

NODES = [
    {"type": "PipeWire:Interface:Client", "info": {"props": {"application.name": "x"}}},
    {"type": "PipeWire:Interface:Node", "info": {"props": {"node.name": "echo-cancel-source"}}},
    {"type": "PipeWire:Interface:Node", "info": {"props": {"media.class": "Audio/Sink"}}},
    {"type": "PipeWire:Interface:Node", "info": None},
    {"type": "PipeWire:Interface:Node", "info": {"props": {"node.name": "speakers"}}},
]

PW_DUMP = f"""
if mode == "fail":
    sys.stderr.write("Host is down\\n")
    sys.exit(1)
if mode == "garbage":
    print("not json")
else:
    print({json.dumps(NODES)!r})
"""


@pytest.fixture
def fake_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    directory = tmp_path / "fake"
    directory.mkdir()
    (tmp_path / "bin").mkdir()
    monkeypatch.setenv("FAKE_DIR", str(directory))
    monkeypatch.setenv("PATH", str(tmp_path / "bin"))

    return directory


def install(tmp_path: Path, name: str, body: str) -> None:
    script = tmp_path / "bin" / name
    script.write_text(f"#!{sys.executable}\n{PRELUDE}{textwrap.dedent(body)}")
    script.chmod(script.stat().st_mode | stat.S_IEXEC)


def contents(path: Path) -> str:
    return path.read_text() if path.exists() else ""


async def read_when_written(path: Path) -> str:
    for _ in range(1000):
        if text := contents(path):
            return text

        await asyncio.sleep(0.01)

    raise TimeoutError(f"{path} was not written")


def is_running(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False

    return True


async def test_microphone_yields_frames_and_stops_the_process(
    tmp_path: Path, fake_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install(tmp_path, "pw-record", PW_RECORD)
    monkeypatch.setenv("FAKE_MODE", "frames")

    async with Microphone("echo-cancel-source") as microphone:
        frames = microphone.frames()
        first, second = await anext(frames), await anext(frames)

    args = json.loads((fake_dir / "args").read_text())
    assert first.dtype == np.int16
    assert first.tolist() == [1] * 1280
    assert second.tolist() == [2] * 1280
    assert args[:2] == ["--raw", "--rate"]
    assert ["--target", "echo-cancel-source"] == args[-3:-1]
    assert args[-1] == "-"
    assert "lares_capture" in " ".join(args)
    assert not is_running(int((fake_dir / "pid").read_text()))


async def test_microphone_without_a_target_uses_the_default_source(
    tmp_path: Path, fake_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install(tmp_path, "pw-record", PW_RECORD)
    monkeypatch.setenv("FAKE_MODE", "frames")

    async with Microphone() as microphone:
        await anext(microphone.frames())

    assert "--target" not in json.loads((fake_dir / "args").read_text())


async def test_microphone_reports_the_process_exiting_with_its_stderr(
    tmp_path: Path, fake_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install(tmp_path, "pw-record", PW_RECORD)
    monkeypatch.setenv("FAKE_MODE", "exit")

    with pytest.raises(AudioError, match=r"pw-record exited with code 3: .*no such node"):
        async with Microphone() as microphone:
            async for _ in microphone.frames():
                pytest.fail("a partial frame must not be yielded")


async def test_cancelling_the_microphone_stops_the_process(
    tmp_path: Path, fake_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install(tmp_path, "pw-record", PW_RECORD)
    monkeypatch.setenv("FAKE_MODE", "frames")

    async def capture() -> None:
        async with Microphone() as microphone:
            async for _ in microphone.frames():
                pass

    task = asyncio.create_task(capture())
    pid = int(await read_when_written(fake_dir / "pid"))
    await asyncio.sleep(0.05)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert not is_running(pid)


async def test_a_missing_program_is_named(fake_dir: Path) -> None:
    with pytest.raises(AudioError, match="pw-record"):
        async with Microphone():
            pytest.fail("must not start")

    with pytest.raises(AudioError, match="pw-play"):
        await Speaker(22050).write(b"\0\0")


async def test_speaker_plays_everything_before_finish_returns(
    tmp_path: Path, fake_dir: Path
) -> None:
    install(tmp_path, "pw-play", PW_PLAY)
    speaker = Speaker(22050, target="speakers")

    await speaker.write(b"\x01\x00" * 100)
    await speaker.write(b"\x02\x00" * 100)
    await speaker.finish()

    args = json.loads((fake_dir / "args").read_text())
    assert (fake_dir / "played").read_text() == "done"
    assert (fake_dir / "audio").read_bytes() == b"\x01\x00" * 100 + b"\x02\x00" * 100
    assert args[args.index("--rate") + 1] == "22050"
    assert ["--target", "speakers"] == args[-3:-1]
    assert "lares_voice" in " ".join(args)
    assert not is_running(int((fake_dir / "pid").read_text()))


async def test_finish_without_writes_does_nothing(fake_dir: Path) -> None:
    await Speaker(22050).finish()

    assert not (fake_dir / "pid").exists()


async def test_finish_raises_when_the_player_fails(
    tmp_path: Path, fake_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install(tmp_path, "pw-play", PW_PLAY)
    monkeypatch.setenv("FAKE_MODE", "fail")
    speaker = Speaker(22050)

    await speaker.write(b"\0\0")

    with pytest.raises(AudioError, match="pw-play exited with code 1: cannot play"):
        await speaker.finish()


async def test_abort_during_a_blocked_write_ends_the_write_quietly(
    tmp_path: Path, fake_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install(tmp_path, "pw-play", PW_PLAY)
    monkeypatch.setenv("FAKE_MODE", "block")
    speaker = Speaker(22050)
    write = asyncio.create_task(speaker.write(b"\0" * 5_000_000))
    pid = int(await read_when_written(fake_dir / "pid"))
    await asyncio.sleep(0.05)
    assert not write.done()

    await speaker.abort()
    await asyncio.wait_for(write, 5)

    assert not is_running(pid)
    await speaker.write(b"\0\0")
    await speaker.finish()


async def test_abort_while_the_player_starts_stops_it(tmp_path: Path, fake_dir: Path) -> None:
    install(tmp_path, "pw-play", PW_PLAY)
    speaker = Speaker(22050)
    write = asyncio.create_task(speaker.write(b"\0\0"))
    await asyncio.sleep(0)

    await speaker.abort()
    await asyncio.wait_for(write, 5)

    assert speaker._child is not None
    assert speaker._child.process.returncode is not None
    assert not (fake_dir / "played").exists()


async def test_abort_during_finish_ends_it_quietly(
    tmp_path: Path, fake_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install(tmp_path, "pw-play", PW_PLAY)
    monkeypatch.setenv("FAKE_MODE", "slow")
    speaker = Speaker(22050)
    await speaker.write(b"\0\0")
    finish = asyncio.create_task(speaker.finish())
    await read_when_written(fake_dir / "audio")

    await speaker.abort()

    await asyncio.wait_for(finish, 5)


async def test_the_player_dying_mid_write_raises(
    tmp_path: Path, fake_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install(tmp_path, "pw-play", PW_PLAY)
    monkeypatch.setenv("FAKE_MODE", "die")
    speaker = Speaker(22050)

    with pytest.raises(AudioError, match="pw-play exited with code 4: device lost"):
        await speaker.write(b"\0" * 5_000_000)


async def test_cancelling_finish_stops_the_process(
    tmp_path: Path, fake_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install(tmp_path, "pw-play", PW_PLAY)
    monkeypatch.setenv("FAKE_MODE", "slow")
    speaker = Speaker(22050)
    await speaker.write(b"\0\0")
    pid = int(await read_when_written(fake_dir / "pid"))
    finish = asyncio.create_task(speaker.finish())
    await read_when_written(fake_dir / "audio")

    finish.cancel()
    with pytest.raises(asyncio.CancelledError):
        await finish

    assert not is_running(pid)


async def test_leaving_the_speaker_context_stops_the_process(
    tmp_path: Path, fake_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install(tmp_path, "pw-play", PW_PLAY)
    monkeypatch.setenv("FAKE_MODE", "slow")

    async with Speaker(22050) as speaker:
        await speaker.write(b"\0\0")
        pid = int(await read_when_written(fake_dir / "pid"))

    assert not is_running(pid)


async def test_check_devices_accepts_existing_nodes(tmp_path: Path, fake_dir: Path) -> None:
    install(tmp_path, "pw-dump", PW_DUMP)

    await check_devices("echo-cancel-source", "speakers")


async def test_check_devices_names_the_missing_nodes(tmp_path: Path, fake_dir: Path) -> None:
    install(tmp_path, "pw-dump", PW_DUMP)

    with pytest.raises(AudioError, match="'nope'") as error:
        await check_devices("speakers", "nope", "")

    assert "speakers'" not in str(error.value)


async def test_check_devices_skips_empty_names_without_running_pw_dump(fake_dir: Path) -> None:
    await check_devices("", "")
    await check_devices()


@pytest.mark.parametrize(("mode", "expected"), [("fail", "Host is down"), ("garbage", "pw-dump")])
async def test_check_devices_reports_pw_dump_problems(
    tmp_path: Path, fake_dir: Path, monkeypatch: pytest.MonkeyPatch, mode: str, expected: str
) -> None:
    install(tmp_path, "pw-dump", PW_DUMP)
    monkeypatch.setenv("FAKE_MODE", mode)

    with pytest.raises(AudioError, match=expected):
        await check_devices("speakers")


async def test_check_devices_names_a_missing_pw_dump(fake_dir: Path) -> None:
    with pytest.raises(AudioError, match="pw-dump"):
        await check_devices("speakers")
