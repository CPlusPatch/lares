from pathlib import Path

import pytest

from lares_satellite.config import (
    AudioConfig,
    ConfigError,
    CoreConfig,
    FollowUpConfig,
    MediaConfig,
    SatelliteConfig,
    VadConfig,
    WakeConfig,
    load_config,
    load_token,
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
        ("[audio]\nplayback_tail_s = true\n", "audio.playback_tail_s must be a number"),
        ("[audio]\nplayback_tail_s = -1\n", "audio.playback_tail_s must be at least 0.0, got -1"),
        ("[audio]\nchimes = 1\n", "audio.chimes must be true or false"),
        ("[audio]\nchimes = 'yes'\n", "audio.chimes must be true or false"),
        ("[audio]\necho_cancellation = 'great'\n", "audio.echo_cancellation must be one of"),
        ("[audio]\necho_cancellation = true\n", "audio.echo_cancellation must be a string"),
        ("[core]\nurl = 'http://x'\n", "core.url must be a ws:// or wss:// URL"),
        ("[core]\nurl = 'ws://host:port'\n", "core.url must be a ws:// or wss:// URL"),
        ("[core]\ntoken_file = 3\n", "core.token_file must be a string"),
        ("[wake]\nphrase = '  '\n", "wake.phrase must not be empty"),
        ("[media]\non_wake = 'mute'\n", "media.on_wake must be one of 'fade', 'duck', 'off'"),
        ("[media]\nduck_level = 1.5\n", "media.duck_level must be between 0.0 and 1.0"),
        ("[follow_up]\nreply_s = -0.5\n", "follow_up.reply_s must be at least 0.0"),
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


def test_new_settings_default_to_the_documented_values() -> None:
    config = SatelliteConfig()

    assert config.core == CoreConfig("ws://127.0.0.1:7770", "", "")
    assert config.audio.echo_cancellation == "none"
    assert config.audio.playback_tail_s == 0.5
    assert config.audio.chimes is True
    assert config.wake.phrase == "hey jarvis"
    assert config.media == MediaConfig("fade", 0.4)
    assert config.follow_up == FollowUpConfig(6.0, 4.0)


def test_reads_the_core_media_and_follow_up_sections(tmp_path: Path) -> None:
    path = write(
        tmp_path,
        """
[core]
url = "wss://home.example/endpoint"
device = "desk"

[audio]
echo_cancellation = "good"
playback_tail_s = 0
chimes = false

[wake]
phrase = "hey mycroft"

[media]
on_wake = "duck"
duck_level = 0

[follow_up]
question_s = 0
reply_s = 2.5
""",
    )

    config = load_config(path)

    assert config.core == CoreConfig("wss://home.example/endpoint", "desk", "")
    assert config.audio == AudioConfig("", "", "good", 0.0, False)
    assert config.wake.phrase == "hey mycroft"
    assert config.media == MediaConfig("duck", 0.0)
    assert config.follow_up == FollowUpConfig(0.0, 2.5)


def test_token_file_expands_home_and_resolves_from_the_config_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", "/home/someone")

    relative = load_config(write(tmp_path, '[core]\ntoken_file = "secrets/token"\n'))
    home = load_config(write(tmp_path, '[core]\ntoken_file = "~/token"\n'))

    assert relative.core.token_file == str(tmp_path / "secrets" / "token")
    assert home.core.token_file == "/home/someone/token"


def test_token_comes_from_the_environment_first(tmp_path: Path) -> None:
    file = tmp_path / "token"
    file.write_text("from-file\n")

    token = load_token(CoreConfig(token_file=str(file)), {"LARES_TOKEN": " from-env "})

    assert token == "from-env"


def test_token_is_read_from_the_file_and_stripped(tmp_path: Path) -> None:
    file = tmp_path / "token"
    file.write_text("from-file\n")

    assert load_token(CoreConfig(token_file=str(file)), {}) == "from-file"


def test_an_empty_environment_token_falls_back_to_the_file(tmp_path: Path) -> None:
    file = tmp_path / "token"
    file.write_text("from-file")

    assert load_token(CoreConfig(token_file=str(file)), {"LARES_TOKEN": " "}) == "from-file"


def test_no_token_tells_the_user_how_to_set_one() -> None:
    with pytest.raises(ConfigError, match=r"LARES_TOKEN.*core\.token_file.*lares token <device>"):
        load_token(CoreConfig(), {})


def test_an_empty_token_file_is_an_error(tmp_path: Path) -> None:
    file = tmp_path / "token"
    file.write_text("\n")

    with pytest.raises(ConfigError, match=r"is empty.*LARES_TOKEN"):
        load_token(CoreConfig(token_file=str(file)), {})


def test_an_unreadable_token_file_is_an_error(tmp_path: Path) -> None:
    with pytest.raises(ConfigError, match=r"Could not read the token file .*missing"):
        load_token(CoreConfig(token_file=str(tmp_path / "missing")), {})
