import json
from datetime import UTC, datetime

import pytest

from lares_satellite.protocol import (
    Cancel,
    Capabilities,
    ConfirmationRequest,
    ErrorCode,
    ErrorMessage,
    Hello,
    ProtocolError,
    Transcript,
    TurnState,
    TurnStateName,
    UtteranceEnd,
    Volume,
    VolumeChange,
    Wake,
    Welcome,
    decode,
    encode,
)

CAPABILITIES = Capabilities(
    text=False, mic=True, speaker=True, screen=False, wake_word=True, echo_cancellation="basic"
)


def test_hello_encodes_with_version_and_capabilities() -> None:
    hello = Hello(token="secret", device="desk", capabilities=CAPABILITIES)

    assert json.loads(encode(hello)) == {
        "type": "hello",
        "v": 1,
        "token": "secret",
        "device": "desk",
        "capabilities": {
            "text": False,
            "mic": True,
            "speaker": True,
            "screen": False,
            "wake_word": True,
            "echo_cancellation": "basic",
        },
    }


def test_token_is_not_in_repr() -> None:
    hello = Hello(token="secret", device="desk", capabilities=CAPABILITIES)

    assert "secret" not in repr(hello)


def test_encode_omits_none_fields() -> None:
    assert json.loads(encode(Wake(pre_roll_ms=300))) == {"type": "wake", "pre_roll_ms": 300}
    assert json.loads(encode(Wake(pre_roll_ms=0, wake_word="hey jarvis"))) == {
        "type": "wake",
        "pre_roll_ms": 0,
        "wake_word": "hey jarvis",
    }
    assert json.loads(encode(Cancel())) == {"type": "cancel"}
    assert json.loads(encode(Cancel("t1"))) == {"type": "cancel", "turn_id": "t1"}
    assert json.loads(encode(UtteranceEnd())) == {"type": "utterance_end"}


def test_decode_builds_the_message() -> None:
    assert decode('{"type":"welcome","v":1,"session_id":"s1"}') == Welcome(1, "s1")
    assert decode(
        '{"type":"turn_state","turn_id":"t","state":"done","ends_conversation":true}'
    ) == TurnState("t", TurnStateName.DONE, True)
    assert decode('{"type":"turn_state","turn_id":"t","state":"replying"}') == TurnState(
        "t", TurnStateName.REPLYING
    )
    assert decode('{"type":"error","code":"internal","message":""}') == ErrorMessage(
        ErrorCode.INTERNAL, ""
    )
    assert decode('{"type":"transcript","turn_id":"t","text":""}') == Transcript("t", "")
    assert decode('{"type":"volume","turn_id":"t","change":"down"}') == Volume(
        "t", VolumeChange.DOWN
    )


def test_decode_parses_the_confirmation_deadline() -> None:
    message = decode(
        json.dumps(
            {
                "type": "confirmation_request",
                "turn_id": "t",
                "confirmation_id": "c",
                "question": "Sure?",
                "expires_at": "2026-12-16T10:00:00.000Z",
            }
        )
    )

    assert isinstance(message, ConfirmationRequest)
    assert message.expires_at == datetime(2026, 12, 16, 10, tzinfo=UTC)


def test_decode_ignores_unknown_fields() -> None:
    message = decode('{"type":"audio_stop","turn_id":"t","extra":[1]}')

    assert message.type == "audio_stop"


def test_decode_keeps_the_optional_turn_id_of_an_error() -> None:
    message = decode('{"type":"error","code":"internal","message":"x","turn_id":"t"}')

    assert message == ErrorMessage(ErrorCode.INTERNAL, "x", "t")


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("not json", "not JSON"),
        ("[1]", "JSON object"),
        ("{}", "unknown message type None"),
        ('{"type":"nope"}', "unknown message type 'nope'"),
        ('{"type":3}', "unknown message type 3"),
        ('{"type":"audio_stop"}', "audio_stop.turn_id"),
        ('{"type":"audio_stop","turn_id":""}', "audio_stop.turn_id"),
        ('{"type":"audio_stop","turn_id":3}', "audio_stop.turn_id"),
        ('{"type":"audio_start","turn_id":"t","rate":0}', "audio_start.rate"),
        ('{"type":"audio_start","turn_id":"t","rate":true}', "audio_start.rate"),
        ('{"type":"audio_start","turn_id":"t","rate":16000.5}', "audio_start.rate"),
        ('{"type":"welcome","v":2,"session_id":"s"}', "welcome.v"),
        ('{"type":"welcome","v":true,"session_id":"s"}', "welcome.v"),
        ('{"type":"turn_state","turn_id":"t","state":"sleeping"}', "turn_state.state"),
        ('{"type":"turn_state","turn_id":"t","state":1}', "turn_state.state"),
        (
            '{"type":"turn_state","turn_id":"t","state":"done","ends_conversation":"yes"}',
            "turn_state.ends_conversation",
        ),
        ('{"type":"error","code":"odd","message":"x"}', "error.code"),
        ('{"type":"error","code":"internal","message":"x","turn_id":""}', "error.turn_id"),
        (
            '{"type":"confirmation_request","turn_id":"t","confirmation_id":"c",'
            '"question":"q","expires_at":"soon"}',
            "confirmation_request.expires_at",
        ),
        (
            '{"type":"confirmation_request","turn_id":"t","confirmation_id":"c",'
            '"question":"q","expires_at":"2026-12-16T10:00:00"}',
            "confirmation_request.expires_at",
        ),
    ],
)
def test_decode_rejects_invalid_messages(text: str, expected: str) -> None:
    with pytest.raises(ProtocolError, match=expected):
        decode(text)


def test_only_done_cancelled_and_failed_are_final() -> None:
    final = {state for state in TurnStateName if state.is_final}

    assert final == {TurnStateName.DONE, TurnStateName.CANCELLED, TurnStateName.FAILED}
