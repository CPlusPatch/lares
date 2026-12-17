"""What the endpoint knows about the core's current turn."""

from dataclasses import dataclass
from typing import Literal

from lares_satellite.protocol import TurnStateName

# Characters that can follow the "?" of a spoken question.
CLOSERS = " \t\r\n\"')]}\u201d\u2019\u00bb\u203a"

# "asked": the request arrived. "spoken": its audio ended. "windowed": a window was opened for it.
Question = Literal["none", "asked", "spoken", "windowed"]


@dataclass
class Turn:
    id: str
    state: TurnStateName = TurnStateName.LISTENING
    from_wake_word: bool = False
    spoke: bool = False
    reply: str = ""
    transcript: str | None = None
    question: Question = "none"
    windowed: bool = False
    ends_conversation: bool = False
    chimed_error: bool = False
    changed_volume: bool = False

    @property
    def heard_nothing(self) -> bool:
        return self.transcript is not None and not self.transcript.strip()

    @property
    def asks_question(self) -> bool:
        return self.reply.rstrip(CLOSERS).endswith("?")

    def mark_windowed(self) -> None:
        """Records that a window was opened, so the same turn or question gets only one."""
        if self.state is TurnStateName.CONFIRMING:
            self.question = "windowed"
        else:
            self.windowed = True
