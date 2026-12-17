"""Checks the Python side of the endpoint protocol against the core's JSON Schema."""

import json
from dataclasses import fields
from pathlib import Path
from typing import Any, get_args

import pytest
from jsonschema import Draft202012Validator

from lares_satellite.protocol import (
    Cancel,
    Capabilities,
    EchoCancellation,
    EndpointMessage,
    ErrorCode,
    Hello,
    TurnStateName,
    UtteranceEnd,
    VolumeChange,
    Wake,
    decode,
    encode,
)

SCHEMA_PATH = Path(__file__).parents[3] / "packages" / "protocol" / "schemas" / "endpoint_v1.json"
SCHEMA = json.loads(SCHEMA_PATH.read_text())

CORE_SAMPLES = [
    {"type": "welcome", "v": 1, "session_id": "s1"},
    {"type": "turn_state", "turn_id": "t1", "state": "thinking"},
    {"type": "reply_delta", "turn_id": "t1", "text": "Hello"},
    {
        "type": "confirmation_request",
        "turn_id": "t1",
        "confirmation_id": "c1",
        "question": "Turn off the lights?",
        "expires_at": "2026-12-16T10:00:00.000Z",
    },
    {"type": "error", "code": "bad_message", "message": "No."},
    {"type": "error", "code": "internal", "message": "Oops", "turn_id": "t1"},
    {"type": "transcript", "turn_id": "t1", "text": "what time is it"},
    {"type": "audio_start", "turn_id": "t1", "rate": 24000},
    {"type": "audio_stop", "turn_id": "t1"},
    {"type": "volume", "turn_id": "t1", "change": "up"},
]


def validator(name: str) -> Draft202012Validator:
    return Draft202012Validator(
        {"$schema": SCHEMA["$schema"], "$defs": SCHEMA["$defs"], "$ref": f"#/$defs/{name}"}
    )


def variant(name: str, type_: str) -> dict[str, Any]:
    for option in SCHEMA["$defs"][name]["oneOf"]:
        if option["properties"]["type"]["const"] == type_:
            return option

    raise AssertionError(f"{name} has no {type_}")


def capabilities(echo: EchoCancellation) -> Capabilities:
    return Capabilities(
        text=False, mic=True, speaker=True, screen=False, wake_word=True, echo_cancellation=echo
    )


ENDPOINT_MESSAGES: list[EndpointMessage] = [
    *(Hello("token", "desk", capabilities(echo)) for echo in get_args(EchoCancellation)),
    Wake(pre_roll_ms=0),
    Wake(pre_roll_ms=480, wake_word="hey jarvis"),
    UtteranceEnd(),
    Cancel(),
    Cancel(turn_id="t1"),
]


@pytest.mark.parametrize("message", ENDPOINT_MESSAGES)
def test_encoded_messages_match_the_schema(message: EndpointMessage) -> None:
    validator("endpoint_message").validate(json.loads(encode(message)))


def test_samples_cover_every_core_message() -> None:
    schema_types = {
        option["properties"]["type"]["const"] for option in SCHEMA["$defs"]["core_message"]["oneOf"]
    }

    assert {sample["type"] for sample in CORE_SAMPLES} == schema_types


@pytest.mark.parametrize("sample", CORE_SAMPLES, ids=lambda sample: json.dumps(sample)[:60])
def test_core_samples_match_the_schema_and_decode(sample: dict[str, Any]) -> None:
    validator("core_message").validate(sample)

    assert decode(json.dumps(sample)).type == sample["type"]


def test_turn_states_match_the_schema() -> None:
    schema = variant("core_message", "turn_state")["properties"]["state"]["enum"]

    assert {state.value for state in TurnStateName} == set(schema)


def test_error_codes_match_the_schema() -> None:
    schema = variant("core_message", "error")["properties"]["code"]["enum"]

    assert {code.value for code in ErrorCode} == set(schema)


def test_volume_changes_match_the_schema() -> None:
    schema = variant("core_message", "volume")["properties"]["change"]["enum"]

    assert {change.value for change in VolumeChange} == set(schema)


def test_capabilities_match_the_schema() -> None:
    properties = variant("endpoint_message", "hello")["properties"]["capabilities"]["properties"]

    assert {spec.name for spec in fields(Capabilities)} == set(properties)
    assert set(get_args(EchoCancellation)) == set(properties["echo_cancellation"]["enum"])
