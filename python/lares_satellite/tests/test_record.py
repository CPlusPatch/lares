import asyncio
import os
import sys
from collections.abc import AsyncIterator, Iterable
from pathlib import Path

import numpy as np
import pytest
from endpoint_kit import QUIET, SPEECH, WAKE, FakeChimes, FakeDetector, FakeVad, Rig, config, frame

from lares_satellite.__main__ import parse_args
from lares_satellite.capture import Capture
from lares_satellite.listen import read_wav
from lares_satellite.record import (
    Prompt,
    RecordError,
    missing_prompts,
    read_line,
    record_all,
    take_answer,
    take_request,
    write_wav,
)
from lares_satellite.vad import Endpointer

Calls = list[tuple[object, ...]]


def corpus(directory: Path, text: str) -> Path:
    (directory / "corpus.toml").write_text(text, encoding="utf-8")

    return directory


def case(wav: str, text: str = "What time is it?", answer: str | None = None) -> str:
    lines = ["[[cases]]", f'wav = "{wav}"', f'text = "{text}"']
    if answer:
        lines.append(f'answer = "{answer}"')

    return "\n".join(lines) + "\n"


def names(prompts: list[Prompt]) -> list[str]:
    return [prompt.path.name for prompt in prompts]


def test_missing_prompts_follow_the_corpus_order_with_answers_after_their_case(
    tmp_path: Path,
) -> None:
    corpus(tmp_path, case("a.wav", "Delete it", "yes-please.wav") + case("b.wav", "Hello"))

    prompts = missing_prompts(tmp_path)

    assert prompts == [
        Prompt(tmp_path / "a.wav", "Delete it", after_wake=True),
        Prompt(tmp_path / "yes-please.wav", "yes please", after_wake=False),
        Prompt(tmp_path / "b.wav", "Hello", after_wake=True),
    ]


def test_missing_prompts_skip_files_that_exist(tmp_path: Path) -> None:
    corpus(tmp_path, case("a.wav", answer="yes.wav") + case("b.wav"))
    (tmp_path / "a.wav").write_bytes(b"")
    (tmp_path / "yes.wav").write_bytes(b"")

    assert names(missing_prompts(tmp_path)) == ["b.wav"]


def test_missing_prompts_list_a_shared_answer_once(tmp_path: Path) -> None:
    corpus(tmp_path, case("a.wav", answer="yes.wav") + case("b.wav", answer="yes.wav"))

    assert names(missing_prompts(tmp_path)) == ["a.wav", "yes.wav", "b.wav"]


def test_missing_prompts_ignore_other_keys(tmp_path: Path) -> None:
    corpus(tmp_path, case("a.wav") + 'expect = { tool = "x" }\n')

    assert names(missing_prompts(tmp_path)) == ["a.wav"]


def test_missing_prompts_do_not_need_text_for_a_file_that_exists(tmp_path: Path) -> None:
    corpus(tmp_path, case("a.wav", text="  "))
    (tmp_path / "a.wav").write_bytes(b"")

    assert missing_prompts(tmp_path) == []


@pytest.mark.parametrize(
    "text",
    [
        "[[cases",
        "cases = 3\n",
        "cases = [1]\n",
        '[[cases]]\ntext = "x"\n',
        '[[cases]]\nwav = 3\ntext = "x"\n',
        '[[cases]]\nwav = "a.wav"\n',
        '[[cases]]\nwav = "a.wav"\ntext = 3\n',
        '[[cases]]\nwav = "a.wav"\ntext = "x"\nanswer = 3\n',
        '[[cases]]\nwav = "sub/a.wav"\ntext = "x"\n',
        '[[cases]]\nwav = "a.wav"\ntext = "x"\nanswer = "../y.wav"\n',
        '[[cases]]\nwav = "a.wav"\ntext = "  "\n',
    ],
)
def test_missing_prompts_reject_a_bad_corpus_naming_corpus_toml(tmp_path: Path, text: str) -> None:
    corpus(tmp_path, text)

    with pytest.raises(RecordError, match=r"corpus\.toml"):
        missing_prompts(tmp_path)


def test_missing_prompts_reject_a_missing_corpus(tmp_path: Path) -> None:
    with pytest.raises(RecordError, match=r"corpus\.toml"):
        missing_prompts(tmp_path)


def test_missing_prompts_reject_bytes_that_are_not_utf8(tmp_path: Path) -> None:
    (tmp_path / "corpus.toml").write_bytes(b"\xff\xfe")

    with pytest.raises(RecordError, match=r"corpus\.toml"):
        missing_prompts(tmp_path)


async def stream(frames: Iterable[np.ndarray]) -> AsyncIterator[np.ndarray]:
    for item in frames:
        yield item


def numbered(kinds: list[int], first: int = 1) -> list[np.ndarray]:
    return [frame(kind, first + index) for index, kind in enumerate(kinds)]


def numbers(frames: list[np.ndarray] | None) -> list[int]:
    assert frames is not None

    return [int(item[1]) for item in frames]


def capture() -> Capture:
    return Capture(
        Endpointer(FakeVad(), silence_s=0.3, start_timeout_s=1.0, max_s=15.0, threshold=0.5)
    )


async def request(kinds: list[int], calls: Calls | None = None) -> list[np.ndarray] | None:
    calls = [] if calls is None else calls

    return await take_request(
        stream(numbered(kinds)),
        config=config(),
        detector=FakeDetector(calls),
        capture=capture(),
        chimes=FakeChimes(calls),
    )


async def test_a_request_starts_with_the_pre_roll_and_ends_at_the_frame_that_ends_it() -> None:
    kinds = [QUIET] * 5 + [WAKE] + [SPEECH] * 8 + [QUIET] * 8 + [QUIET] * 3

    taken = await request(kinds)

    # Three frames of pre-roll with the wake frame last, then up to the end of the utterance.
    assert numbers(taken)[:4] == [4, 5, 6, 7]
    assert numbers(taken)[-1] == 6 + 8 + 4


async def test_a_request_resets_the_detector_then_chimes_at_the_wake_word() -> None:
    calls: Calls = []

    await request([WAKE, SPEECH, SPEECH, QUIET, QUIET, QUIET, QUIET, QUIET], calls)

    assert calls == [("detector", "reset"), ("chime", "listening")]


async def test_a_request_scores_two_seconds_of_silence_before_the_first_frame() -> None:
    detector = FakeDetector([])

    await take_request(
        stream(numbered([WAKE, SPEECH, QUIET, QUIET, QUIET, QUIET, QUIET, QUIET])),
        config=config(),
        detector=detector,
        capture=capture(),
        chimes=FakeChimes([]),
    )

    assert detector.scored == 25 + 1


async def test_a_request_gives_none_when_the_wake_word_never_comes() -> None:
    assert await request([QUIET] * 10) is None


async def test_a_request_gives_none_when_no_speech_follows_the_wake_word() -> None:
    assert await request([WAKE] + [QUIET] * 20) is None


async def test_a_request_gives_none_when_the_frames_stop_mid_utterance() -> None:
    assert await request([WAKE, SPEECH, SPEECH]) is None


@pytest.mark.parametrize(
    "kinds",
    [
        [QUIET] * 3 + [WAKE] + [SPEECH] * 8 + [QUIET] * 8,
        [QUIET] * 3 + [WAKE] + [SPEECH] * 5 + [QUIET] * 3 + [SPEECH] * 4 + [QUIET] * 8,
    ],
    ids=["tail into speech", "tail, pause, speech"],
)
async def test_a_request_is_what_the_endpoint_sends_the_core(kinds: list[int]) -> None:
    rig = Rig()
    all_frames = numbered(kinds, first=len(rig.streamed) + 1)
    for item in all_frames:
        rig.endpoint.frame(item)

    taken = await take_request(
        stream(all_frames),
        config=config(),
        detector=FakeDetector([]),
        capture=capture(),
        chimes=FakeChimes([]),
    )

    assert numbers(taken) == rig.streamed
    assert b"".join(item.tobytes() for item in taken or []) == b"".join(
        item.tobytes() for item in all_frames if int(item[1]) in rig.streamed
    )


async def answer(kinds: list[int], first: int = 1, **follow_up: float) -> list[np.ndarray] | None:
    return await take_answer(
        stream(numbered(kinds, first)),
        config=config(**follow_up),
        capture=capture(),
        chimes=FakeChimes([]),
    )


async def test_an_answer_skips_the_deaf_frames_then_starts_with_the_pre_roll() -> None:
    kinds = [QUIET] * 8 + [SPEECH] * 4 + [QUIET] * 8

    taken = await answer(kinds)

    # The first 5 frames are deaf, so the pre-roll starts after them.
    assert numbers(taken)[:5] == [6, 7, 8, 9, 10]
    assert numbers(taken)[-1] > 12


async def test_an_answer_gives_none_when_the_window_closes() -> None:
    assert await answer([QUIET] * 40) is None


async def test_an_answer_waits_the_default_window_when_question_s_is_zero() -> None:
    kinds = [QUIET] * 20 + [SPEECH] * 4 + [QUIET] * 8

    taken = await answer(kinds, question_s=0.0)

    assert taken is not None


async def test_an_answer_is_what_the_endpoint_sends_the_core() -> None:
    rig = Rig()
    rig.start_conversation()
    rig.reply("t1", "Done")
    rig.drain()
    mark = len(rig.streamed)
    kinds = [QUIET] * 7 + [SPEECH] * 4 + [QUIET] * 8
    all_frames = []
    for kind in kinds:
        [number] = rig.feed(kind)
        all_frames.append(frame(kind, number))

    taken = await take_answer(
        stream(all_frames), config=config(), capture=capture(), chimes=FakeChimes([])
    )

    assert numbers(taken) == rig.streamed[mark:]
    assert b"".join(item.tobytes() for item in taken or []) == b"".join(
        item.tobytes() for item in all_frames if int(item[1]) in rig.streamed[mark:]
    )


class Session:
    """Scripted recording, playing and answering for `record_all`."""

    def __init__(self, takes: list[np.ndarray | None], answers: list[str | None]) -> None:
        self.takes = takes
        self.answers = answers
        self.recorded: list[Prompt] = []
        self.played: list[np.ndarray] = []
        self.asked = 0
        self.written: list[tuple[Path, np.ndarray]] = []

    async def record(self, prompt: Prompt) -> np.ndarray | None:
        self.recorded.append(prompt)

        return self.takes.pop(0)

    async def play(self, samples: np.ndarray) -> None:
        self.played.append(samples)

    async def ask(self, question: str) -> str | None:
        self.asked += 1

        return self.answers.pop(0)

    def write(self, path: Path, samples: np.ndarray) -> None:
        self.written.append((path, samples))

    async def run(self, prompts: list[Prompt]) -> int:
        return await record_all(
            prompts, record=self.record, play=self.play, ask=self.ask, write=self.write
        )


def clip(value: int, seconds: float = 1.0) -> np.ndarray:
    return np.full(int(16000 * seconds), value, dtype=np.int16)


def prompts(count: int = 2) -> list[Prompt]:
    return [Prompt(Path(f"/x/{n}.wav"), f"say {n}", after_wake=n % 2 == 0) for n in range(count)]


async def test_enter_keeps_the_take_and_writes_it() -> None:
    session = Session([clip(1), clip(2)], ["", ""])

    kept = await session.run(prompts())

    assert kept == 2
    assert [path.name for path, _ in session.written] == ["0.wav", "1.wav"]


async def test_r_records_the_prompt_again() -> None:
    session = Session([clip(1), clip(2)], ["r", ""])

    kept = await session.run(prompts(1))

    assert kept == 1
    assert len(session.recorded) == 2
    assert session.written[0][1][0] == 2


async def test_p_plays_the_take_and_asks_again() -> None:
    session = Session([clip(1)], ["p", ""])

    kept = await session.run(prompts(1))

    assert kept == 1
    assert session.played[0][0] == 1
    assert session.asked == 2


async def test_an_unknown_answer_asks_again() -> None:
    session = Session([clip(1)], ["what", ""])

    kept = await session.run(prompts(1))

    assert kept == 1
    assert session.asked == 2


async def test_s_skips_the_prompt_and_goes_on() -> None:
    session = Session([clip(1), clip(2)], ["s", ""])

    kept = await session.run(prompts())

    assert kept == 1
    assert [path.name for path, _ in session.written] == ["1.wav"]


@pytest.mark.parametrize("reply", ["q", None])
async def test_q_and_the_end_of_input_stop_without_writing_the_take(reply: str | None) -> None:
    session = Session([clip(1), clip(2)], [reply])

    kept = await session.run(prompts())

    assert kept == 0
    assert session.written == []
    assert len(session.recorded) == 1


async def test_no_speech_records_again_without_asking(capsys: pytest.CaptureFixture[str]) -> None:
    session = Session([None, clip(1)], [""])

    kept = await session.run(prompts(1))

    assert kept == 1
    assert session.asked == 1
    assert "Heard nothing" in capsys.readouterr().out


async def test_the_loop_says_what_to_say_and_how_long_the_take_was(
    capsys: pytest.CaptureFixture[str],
) -> None:
    session = Session([clip(1, 1.5), clip(2)], ["", ""])

    await session.run(prompts())
    out = capsys.readouterr().out

    assert "[1/2] Say the wake word, then: say 0" in out
    assert "[2/2] After the chime, say: say 1" in out
    assert "Heard 1.5 s" in out


def test_write_wav_writes_a_file_read_wav_reads_back(tmp_path: Path) -> None:
    samples = np.arange(-50, 50, dtype=np.int16)

    write_wav(tmp_path / "a.wav", samples)

    assert read_wav(tmp_path / "a.wav").tolist() == samples.tolist()
    assert [path.name for path in tmp_path.iterdir()] == ["a.wav"]


def test_write_wav_replaces_a_file_and_leaves_no_partial_one(tmp_path: Path) -> None:
    write_wav(tmp_path / "a.wav", np.zeros(10, dtype=np.int16))

    write_wav(tmp_path / "a.wav", np.ones(20, dtype=np.int16))

    assert len(read_wav(tmp_path / "a.wav")) == 20
    assert [path.name for path in tmp_path.iterdir()] == ["a.wav"]


def test_write_wav_reports_a_directory_that_is_missing(tmp_path: Path) -> None:
    with pytest.raises(RecordError, match="Could not write"):
        write_wav(tmp_path / "gone" / "a.wav", np.zeros(10, dtype=np.int16))


def test_the_record_command_takes_a_directory_and_the_shared_flags(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(sys, "argv", ["lares-satellite", "record", "corpus", "--threshold", "0.4"])

    args = parse_args()

    assert (args.command, args.directory, args.threshold) == ("record", Path("corpus"), 0.4)


def test_the_record_command_needs_a_directory(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "argv", ["lares-satellite", "record"])

    with pytest.raises(SystemExit):
        parse_args()


async def test_a_line_typed_before_the_question_is_not_its_answer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    master, slave = os.openpty()

    with os.fdopen(slave) as terminal:
        monkeypatch.setattr("sys.stdin", terminal)
        os.write(master, b"\n")
        answer = asyncio.create_task(read_line("? "))
        await asyncio.sleep(0.05)
        os.write(master, b"R\n")

        assert await asyncio.wait_for(answer, 1) == "r"

    os.close(master)
