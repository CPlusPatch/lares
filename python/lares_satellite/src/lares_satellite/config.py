"""The satellite's settings from `~/.config/lares/satellite.toml`."""

import math
import os
import tomllib
from collections.abc import Mapping
from dataclasses import dataclass, field, fields, replace
from pathlib import Path
from typing import Any, Literal, get_args

from websockets.exceptions import InvalidURI
from websockets.uri import parse_uri

from lares_satellite.models import STOCK_WAKE_WORDS
from lares_satellite.protocol import EchoCancellation

THRESHOLD = {"min": 0.01, "max": 1.0}
SECONDS = {"min": 0.1}
FOLLOW_UP_SECONDS = {"min": 0.0}
FRACTION = {"min": 0.0, "max": 1.0}
OnWake = Literal["fade", "duck", "off"]


class ConfigError(Exception):
    pass


@dataclass(frozen=True)
class CoreConfig:
    url: str = "ws://127.0.0.1:7770"
    device: str = ""
    token_file: str = ""


@dataclass(frozen=True)
class AudioConfig:
    capture_device: str = ""
    playback_device: str = ""
    echo_cancellation: EchoCancellation = field(
        default="none", metadata={"choices": get_args(EchoCancellation)}
    )
    playback_tail_s: float = field(default=0.5, metadata={"min": 0.0})
    chimes: bool = True


@dataclass(frozen=True)
class WakeConfig:
    model: str = "hey_jarvis"
    phrase: str = "hey jarvis"
    personal_head: str = ""
    threshold: float = field(default=0.5, metadata=THRESHOLD)


@dataclass(frozen=True)
class VadConfig:
    threshold: float = field(default=0.5, metadata=THRESHOLD)
    silence_s: float = field(default=0.5, metadata=SECONDS)
    start_timeout_s: float = field(default=5.0, metadata=SECONDS)
    max_s: float = field(default=15.0, metadata=SECONDS)


@dataclass(frozen=True)
class MediaConfig:
    on_wake: OnWake = field(default="fade", metadata={"choices": get_args(OnWake)})
    duck_level: float = field(default=0.4, metadata=FRACTION)


@dataclass(frozen=True)
class FollowUpConfig:
    question_s: float = field(default=6.0, metadata=FOLLOW_UP_SECONDS)
    reply_s: float = field(default=4.0, metadata=FOLLOW_UP_SECONDS)


@dataclass(frozen=True)
class SatelliteConfig:
    core: CoreConfig = CoreConfig()
    audio: AudioConfig = AudioConfig()
    wake: WakeConfig = WakeConfig()
    vad: VadConfig = VadConfig()
    media: MediaConfig = MediaConfig()
    follow_up: FollowUpConfig = FollowUpConfig()


SECTIONS = {
    "core": CoreConfig,
    "audio": AudioConfig,
    "wake": WakeConfig,
    "vad": VadConfig,
    "media": MediaConfig,
    "follow_up": FollowUpConfig,
}


def default_config_path() -> Path:
    config_home = os.environ.get("XDG_CONFIG_HOME")
    base = Path(config_home) if config_home else Path.home() / ".config"

    return base / "lares" / "satellite.toml"


def load_config(path: Path | None = None) -> SatelliteConfig:
    """Reads `path`, or the default file if it exists. A missing `path` is an error."""
    if path is None:
        path = default_config_path()
        if not path.exists():
            return SatelliteConfig()

    try:
        with path.open("rb") as file:
            data = tomllib.load(file)
    except (OSError, tomllib.TOMLDecodeError) as error:
        raise ConfigError(f"Could not read {path}: {error}") from error

    for name in data:
        if name not in SECTIONS:
            raise ConfigError(f"{path}: unknown section [{name}]")

    built = {name: _section(cls, data.get(name, {}), name, path) for name, cls in SECTIONS.items()}
    core, wake = built["core"], built["wake"]
    check_url(core.url, f"{path}: core.url")

    if not wake.phrase.strip():
        raise ConfigError(f"{path}: wake.phrase must not be empty")

    built["core"] = replace(core, token_file=resolve_token_file(core.token_file, path.parent))
    built["wake"] = replace(
        wake,
        model=resolve_model(wake.model, path.parent, f"{path}: wake.model"),
        personal_head=resolve_personal_head(
            wake.personal_head, path.parent, f"{path}: wake.personal_head"
        ),
    )

    return SatelliteConfig(**built)


# `Any`: the table is unchecked TOML, and the dataclass varies by section.
def _section(cls: type[Any], table: Any, name: str, path: Path) -> Any:
    if not isinstance(table, dict):
        raise ConfigError(f"{path}: [{name}] must be a table")

    known = {f.name: f for f in fields(cls)}
    values: dict[str, str | float | bool] = {}

    for key, value in table.items():
        if key not in known:
            raise ConfigError(f"{path}: unknown key {name}.{key}")

        values[key] = _value(known[key], value, f"{path}: {name}.{key}")

    return cls(**values)


def _value(spec: Any, value: Any, where: str) -> str | float | bool:
    if spec.type is bool:
        if not isinstance(value, bool):
            raise ConfigError(f"{where} must be true or false")

        return value

    if spec.type is not float:
        if not isinstance(value, str):
            raise ConfigError(f"{where} must be a string")

        choices = spec.metadata.get("choices")
        if choices and value not in choices:
            names = ", ".join(map(repr, choices))
            raise ConfigError(f"{where} must be one of {names}, got {value!r}")

        return value

    if isinstance(value, bool) or not isinstance(value, int | float) or not math.isfinite(value):
        raise ConfigError(f"{where} must be a number")

    low, high = spec.metadata.get("min"), spec.metadata.get("max")
    if (low is not None and value < low) or (high is not None and value > high):
        bounds = f"between {low} and {high}" if high is not None else f"at least {low}"
        raise ConfigError(f"{where} must be {bounds}, got {value}")

    return float(value)


def resolve_model(value: str, base: Path, where: str) -> str:
    """Returns a stock wake word name as is, or an `.onnx` path made absolute from `base`."""
    if value in STOCK_WAKE_WORDS:
        return value

    if not value.endswith(".onnx"):
        names = ", ".join(map(repr, STOCK_WAKE_WORDS))
        raise ConfigError(
            f"{where} must be {names} or a path to an openWakeWord .onnx file, got {value!r}"
        )

    return str(base / Path(value).expanduser())


def resolve_personal_head(value: str, base: Path, where: str) -> str:
    """Returns "" or an `.npz` path made absolute from `base`."""
    if value and not value.endswith(".npz"):
        raise ConfigError(f"{where} must be a path to an .npz file, got {value!r}")

    return str(base / Path(value).expanduser()) if value else ""


def check_url(value: str, where: str) -> None:
    try:
        parse_uri(value)
    except (InvalidURI, ValueError) as error:
        raise ConfigError(f"{where} must be a ws:// or wss:// URL, got {value!r}") from error


def resolve_token_file(value: str, base: Path) -> str:
    """Returns "" or the path made absolute from `base`."""
    return str(base / Path(value).expanduser()) if value else ""


def load_token(core: CoreConfig, env: Mapping[str, str]) -> str:
    """Returns `LARES_TOKEN`, or the contents of `core.token_file`."""
    if token := env.get("LARES_TOKEN", "").strip():
        return token

    hint = "Set LARES_TOKEN or core.token_file. `lares token <device>` makes a token."
    if not core.token_file:
        raise ConfigError(f"No token. {hint}")

    try:
        token = Path(core.token_file).read_text().strip()
    except OSError as error:
        raise ConfigError(f"Could not read the token file {core.token_file}: {error}") from error

    if not token:
        raise ConfigError(f"The token file {core.token_file} is empty. {hint}")

    return token
