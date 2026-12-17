"""The endpoint protocol (packages/protocol/endpoint.ts), from the endpoint's side."""

import json
from collections.abc import Mapping
from dataclasses import MISSING, asdict, dataclass, field, fields
from datetime import datetime
from enum import StrEnum
from typing import Any, ClassVar, Literal, get_args, get_origin

Version = Literal[1]
EchoCancellation = Literal["none", "basic", "good"]

PROTOCOL_VERSION: Version = 1
EMPTY_OK = {"empty": True}


class ProtocolError(Exception):
    pass


@dataclass(frozen=True)
class Capabilities:
    text: bool
    mic: bool
    speaker: bool
    screen: bool
    wake_word: bool
    echo_cancellation: EchoCancellation


@dataclass(frozen=True)
class Hello:
    type: ClassVar[str] = "hello"
    token: str = field(repr=False)
    device: str
    capabilities: Capabilities
    v: Version = PROTOCOL_VERSION


@dataclass(frozen=True)
class Wake:
    type: ClassVar[str] = "wake"
    pre_roll_ms: int
    wake_word: str | None = None


@dataclass(frozen=True)
class UtteranceEnd:
    type: ClassVar[str] = "utterance_end"


@dataclass(frozen=True)
class Cancel:
    type: ClassVar[str] = "cancel"
    turn_id: str | None = None


EndpointMessage = Hello | Wake | UtteranceEnd | Cancel


class TurnStateName(StrEnum):
    LISTENING = "listening"
    THINKING = "thinking"
    REPLYING = "replying"
    CONFIRMING = "confirming"
    DONE = "done"
    CANCELLED = "cancelled"
    FAILED = "failed"

    @property
    def is_final(self) -> bool:
        return self in (TurnStateName.DONE, TurnStateName.CANCELLED, TurnStateName.FAILED)


class ErrorCode(StrEnum):
    UNAUTHORIZED = "unauthorized"
    UNSUPPORTED_VERSION = "unsupported_version"
    BAD_MESSAGE = "bad_message"
    BRAIN_UNAVAILABLE = "brain_unavailable"
    SPEECH_UNAVAILABLE = "speech_unavailable"
    INTERNAL = "internal"


@dataclass(frozen=True)
class Welcome:
    type: ClassVar[str] = "welcome"
    v: Version
    session_id: str


@dataclass(frozen=True)
class TurnState:
    type: ClassVar[str] = "turn_state"
    turn_id: str
    state: TurnStateName
    ends_conversation: bool = False


@dataclass(frozen=True)
class ReplyDelta:
    type: ClassVar[str] = "reply_delta"
    turn_id: str
    text: str


@dataclass(frozen=True)
class ConfirmationRequest:
    type: ClassVar[str] = "confirmation_request"
    turn_id: str
    confirmation_id: str
    question: str
    expires_at: datetime


@dataclass(frozen=True)
class ErrorMessage:
    type: ClassVar[str] = "error"
    code: ErrorCode
    message: str = field(metadata=EMPTY_OK)
    turn_id: str | None = None


@dataclass(frozen=True)
class Transcript:
    type: ClassVar[str] = "transcript"
    turn_id: str
    text: str = field(metadata=EMPTY_OK)


@dataclass(frozen=True)
class AudioStart:
    type: ClassVar[str] = "audio_start"
    turn_id: str
    rate: int = field(metadata={"min": 1})


@dataclass(frozen=True)
class AudioStop:
    type: ClassVar[str] = "audio_stop"
    turn_id: str


class VolumeChange(StrEnum):
    UP = "up"
    DOWN = "down"


@dataclass(frozen=True)
class Volume:
    type: ClassVar[str] = "volume"
    turn_id: str
    change: VolumeChange


CoreMessage = (
    Welcome
    | TurnState
    | ReplyDelta
    | ConfirmationRequest
    | ErrorMessage
    | Transcript
    | AudioStart
    | AudioStop
    | Volume
)

CORE_MESSAGES: dict[str, type[CoreMessage]] = {cls.type: cls for cls in get_args(CoreMessage)}


def encode(message: EndpointMessage) -> str:
    """Returns the JSON text of `message`, without the fields that are None."""
    body = {key: value for key, value in asdict(message).items() if value is not None}

    return json.dumps({"type": message.type, **body}, separators=(",", ":"))


def decode(text: str) -> CoreMessage:
    """Parses one core message, or raises `ProtocolError` if it doesn't match the protocol."""
    try:
        data = json.loads(text)
    except ValueError as error:
        raise ProtocolError(f"not JSON: {error}") from error

    if not isinstance(data, dict):
        raise ProtocolError("a message must be a JSON object")

    name = data.get("type")
    cls = CORE_MESSAGES.get(name) if isinstance(name, str) else None
    if cls is None:
        raise ProtocolError(f"unknown message type {name!r}")

    values = {}
    for spec in fields(cls):
        if spec.name not in data:
            if spec.default is not MISSING:
                continue

            raise ProtocolError(f"{cls.type}.{spec.name} is missing")

        values[spec.name] = _convert(
            spec.type, data[spec.name], spec.metadata, f"{cls.type}.{spec.name}"
        )

    return cls(**values)


# `Any`: the value is unchecked JSON, and `kind` is any field type.
def _convert(kind: Any, value: Any, metadata: Mapping[str, Any], where: str) -> Any:
    original = value
    if type(None) in get_args(kind):
        (kind,) = (arg for arg in get_args(kind) if arg is not type(None))

    if kind is bool:
        valid = isinstance(value, bool)
    elif kind is int:
        valid = isinstance(value, int) and not isinstance(value, bool)
        valid = valid and value >= metadata.get("min", 0)
    elif kind is str:
        valid = isinstance(value, str) and (value != "" or metadata.get("empty", False))
    elif kind is datetime:
        value = _timestamp(value)
        valid = value is not None
    elif get_origin(kind) is Literal:
        valid = any(value == arg and type(value) is type(arg) for arg in get_args(kind))
    else:
        valid = isinstance(value, str) and value in {member.value for member in kind}
        value = kind(value) if valid else value

    if not valid:
        raise ProtocolError(f"{where} is invalid, got {original!r}")

    return value


def _timestamp(value: object) -> datetime | None:
    """Parses an ISO 8601 time with a zone, or returns None."""
    if not isinstance(value, str):
        return None

    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None

    return parsed if parsed.tzinfo is not None else None
