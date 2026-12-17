"""What to do after a turn's latest state, once the speaker is quiet."""

from dataclasses import dataclass

from lares_satellite.chimes import Chime
from lares_satellite.config import FollowUpConfig
from lares_satellite.protocol import TurnStateName
from lares_satellite.turn import Turn


@dataclass(frozen=True)
class Window:
    """Listen for `seconds` without the wake word."""

    seconds: float
    chime: bool = True


@dataclass(frozen=True)
class Over:
    """The conversation is over. A failed turn ends with `error` unless the core already said so."""

    chime: Chime | None


def next_step(turn: Turn, config: FollowUpConfig) -> Window | Over | None:
    """Returns None when the turn is still going."""
    match turn.state:
        case TurnStateName.CONFIRMING:
            if turn.question == "spoken" and config.question_s > 0:
                return Window(config.question_s)

            return None
        case TurnStateName.DONE:
            return _after_done(turn, config)
        case TurnStateName.CANCELLED:
            return Over("idle")
        case TurnStateName.FAILED:
            return Over(None if turn.spoke or turn.chimed_error else "error")
        case _:
            return None


def _after_done(turn: Turn, config: FollowUpConfig) -> Window | Over:
    if turn.windowed or turn.ends_conversation:
        return Over("idle")

    if turn.reply.strip() or turn.changed_volume:
        seconds = config.question_s if turn.asks_question else config.reply_s

        return Window(seconds) if seconds > 0 else Over("idle")

    # They said the wake word and paused before the command.
    if turn.heard_nothing and turn.from_wake_word and config.question_s > 0:
        return Window(config.question_s, chime=False)

    return Over("idle")
