from pathlib import Path

import pytest

from lares_satellite.config import (
    AudioConfig,
    ConfigError,
    SatelliteConfig,
    VadConfig,
    WakeConfig,
    load_config,
)


def write(tmp_path: Path, text: str) -> Path:
    path = tmp_path / "satellite.toml"
    path.write_text(text)

    return path


def test_missing_default_file_gives_defaults(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))

    assert load_config() == SatelliteConfig()


def test_default_file_is_read_from_xdg_config_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    (tmp_path / "lares").mkdir()
    (tmp_path / "lares" / "satellite.toml").write_text("[wake]\nthreshold = 0.7\n")

    assert load_config().wake.threshold == 0.7


def test_explicit_missing_file_is_an_error(tmp_path: Path) -> None:
    with pytest.raises(ConfigError, match=r"missing\.toml"):
        load_config(tmp_path / "missing.toml")


def test_reads_every_section(tmp_path: Path) -> None:
    path = write(
        tmp_path,
        """
[audio]
capture_device = "echo-cancel-source"
playback_device = "speakers"

[wake]
threshold = 1

[vad]
threshold = 0.6
silence_s = 0.8
start_timeout_s = 4
max_s = 10.5
""",
    )

    config = load_config(path)

    assert config.audio == AudioConfig("echo-cancel-source", "speakers")
    assert config.wake == WakeConfig(threshold=1.0)
    assert config.vad == VadConfig(0.6, 0.8, 4.0, 10.5)


def test_paths_expand_home_and_resolve_from_the_config_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", "/home/someone")
    path = write(
        tmp_path,
        '[wake]\nmodel = "heads/mine.onnx"\npersonal_head = "~/heads/me.npz"\n',
    )

    wake = load_config(path).wake

    assert wake.model == str(tmp_path / "heads" / "mine.onnx")
    assert wake.personal_head == "/home/someone/heads/me.npz"


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("[nope]\n", "unknown section \\[nope\\]"),
        ("[wake]\nmodle = 'x'\n", "unknown key wake.modle"),
        ("[wake]\nthreshold = 'high'\n", "wake.threshold must be a number"),
        ("[wake]\nthreshold = true\n", "wake.threshold must be a number"),
        ("[wake]\nthreshold = 1.5\n", "wake.threshold must be between 0.01 and 1.0, got 1.5"),
        ("[wake]\nthreshold = 0\n", "wake.threshold must be between 0.01 and 1.0, got 0"),
        ("[vad]\nsilence_s = nan\n", "vad.silence_s must be a number"),
        ("[wake]\nmodel = 3\n", "wake.model must be a string"),
        ("[wake]\nmodel = 'alexa'\n", "wake.model must be 'hey_jarvis' or a path"),
        ("[wake]\npersonal_head = 'me.onnx'\n", "wake.personal_head must be a path to an .npz"),
        ("[vad]\nsilence_s = 0\n", "vad.silence_s must be at least 0.1, got 0"),
        ("[audio]\ncapture_device = 1\n", "audio.capture_device must be a string"),
        ("wake = 3\n", "\\[wake\\] must be a table"),
        ("[wake\n", "satellite.toml"),
    ],
)
def test_bad_config_names_the_file_and_key(tmp_path: Path, text: str, expected: str) -> None:
    path = write(tmp_path, text)

    with pytest.raises(ConfigError, match=expected) as error:
        load_config(path)

    assert str(path) in str(error.value)
