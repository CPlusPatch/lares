import logging
import os
import stat
import sys
from pathlib import Path

import pytest

from lares_satellite import tools

SCRIPT = """
import os, sys, time
with open(os.environ["FAKE_DIR"] + "/pid", "w") as file:
    file.write(str(os.getpid()))
mode = os.environ.get("FAKE_MODE", "")
if mode == "hang":
    time.sleep(60)
if mode == "fail":
    sys.stderr.write("no such thing\\n")
    sys.exit(3)
if mode == "one":
    sys.exit(1)
print("hello")
"""


@pytest.fixture
def fake_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    directory = tmp_path / "fake"
    directory.mkdir()
    (tmp_path / "bin").mkdir()
    script = tmp_path / "bin" / "tool"
    script.write_text(f"#!{sys.executable}\n{SCRIPT}")
    script.chmod(script.stat().st_mode | stat.S_IEXEC)
    monkeypatch.setenv("FAKE_DIR", str(directory))
    monkeypatch.setenv("PATH", str(tmp_path / "bin"))

    return directory


def is_running(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False

    return True


async def test_run_returns_stdout(fake_dir: Path) -> None:
    assert await tools.run("tool") == "hello\n"


async def test_run_warns_and_returns_none_for_a_missing_tool(
    fake_dir: Path, caplog: pytest.LogCaptureFixture
) -> None:
    with caplog.at_level(logging.WARNING):
        assert await tools.run("nope") is None

    assert "Could not run nope" in caplog.text


async def test_run_warns_with_stderr_on_a_failing_exit(
    fake_dir: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("FAKE_MODE", "fail")

    with caplog.at_level(logging.WARNING):
        assert await tools.run("tool") is None

    assert "tool exited with code 3: no such thing" in caplog.text


async def test_run_accepts_listed_exit_codes(
    fake_dir: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("FAKE_MODE", "one")

    with caplog.at_level(logging.WARNING):
        assert await tools.run("tool", codes=(0, 1)) == ""

    assert not caplog.text


async def test_run_kills_a_hung_tool_after_the_timeout(
    fake_dir: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("FAKE_MODE", "hang")
    monkeypatch.setattr(tools, "TIMEOUT_S", 0.3)

    with caplog.at_level(logging.WARNING):
        assert await tools.run("tool") is None

    assert "did not finish" in caplog.text
    assert not is_running(int((fake_dir / "pid").read_text()))
