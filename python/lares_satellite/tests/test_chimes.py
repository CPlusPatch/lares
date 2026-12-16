import asyncio
import logging

import numpy as np
import pytest

from lares_satellite import chimes
from lares_satellite.audio import AudioError
from lares_satellite.chimes import CHIME_RATE, Chime, Chimes, duration_s, render

ALL: list[Chime] = ["listening", "idle", "working", "error"]
PEAK_DB: dict[Chime, float] = {"listening": -20, "idle": -24, "working": -30, "error": -20}


def samples(chime: Chime) -> np.ndarray:
    return np.frombuffer(render(chime), dtype="<i2").astype(float)


@pytest.mark.parametrize("chime", ALL)
def test_chimes_are_short_and_start_and_end_at_zero(chime: Chime) -> None:
    x = samples(chime)

    assert 0.25 <= duration_s(chime) <= 0.45
    assert len(x) == round(duration_s(chime) * CHIME_RATE)
    assert x[0] == 0
    assert x[-1] == 0


@pytest.mark.parametrize("chime", ALL)
def test_chimes_peak_at_their_level(chime: Chime) -> None:
    peak_db = 20 * np.log10(np.abs(samples(chime)).max() / 32768)

    assert peak_db == pytest.approx(PEAK_DB[chime], abs=0.1)


@pytest.mark.parametrize("chime", ALL)
def test_chimes_ease_in_and_out(chime: Chime) -> None:
    x = samples(chime)
    peak = np.abs(x).max()

    assert np.abs(x[: CHIME_RATE // 500]).max() < 0.2 * peak
    assert np.abs(x[-CHIME_RATE // 200 :]).max() < 0.01 * peak


@pytest.mark.parametrize("chime", ALL)
def test_chimes_have_nothing_harsh_above_3_khz(chime: Chime) -> None:
    power = np.abs(np.fft.rfft(samples(chime) * np.hanning(len(samples(chime))))) ** 2
    freqs = np.fft.rfftfreq(len(samples(chime)), 1 / CHIME_RATE)

    assert power[freqs > 3000].sum() < 1e-5 * power.sum()


def dominant_hz(x: np.ndarray) -> float:
    power = np.abs(np.fft.rfft(x * np.hanning(len(x))))

    return float(np.fft.rfftfreq(len(x), 1 / CHIME_RATE)[power.argmax()])


def test_the_pitch_rises_for_listening_and_falls_for_idle() -> None:
    cases: list[tuple[Chime, bool]] = [("listening", True), ("idle", False)]
    for chime, rising in cases:
        x = samples(chime)
        first, last = dominant_hz(x[: len(x) // 4]), dominant_hz(x[len(x) // 2 :])

        assert (last > first) is rising


def test_the_error_chime_is_the_lowest() -> None:
    low = dominant_hz(samples("error"))

    assert 200 <= low <= 270
    assert low < dominant_hz(samples("listening"))
    assert low < dominant_hz(samples("idle"))


def test_render_is_cached() -> None:
    assert render("idle") is render("idle")


class FakeSpeaker:
    def __init__(self, rate: int, target: str, *, fail: bool) -> None:
        self.fail = fail
        self.rate = rate
        self.target = target
        self.written = b""
        self.aborted = False
        self.finished = asyncio.Event()
        self.release = asyncio.Event()

    async def __aenter__(self) -> "FakeSpeaker":
        return self

    async def __aexit__(self, *_: object) -> None:
        self.aborted = not self.release.is_set()

    async def write(self, pcm: bytes) -> None:
        if self.fail:
            raise AudioError("pw-play exited with code 1")

        self.written += pcm

    async def finish(self) -> None:
        self.finished.set()
        await self.release.wait()


class Speakers(list[FakeSpeaker]):
    fail = False


@pytest.fixture
def speakers(monkeypatch: pytest.MonkeyPatch) -> Speakers:
    made = Speakers()

    def make(rate: int, target: str) -> FakeSpeaker:
        made.append(FakeSpeaker(rate, target, fail=made.fail))

        return made[-1]

    monkeypatch.setattr(chimes, "Speaker", make)

    return made


async def test_play_sends_the_chime_to_the_target_and_returns_its_length(
    speakers: Speakers,
) -> None:
    player = Chimes("speakers", enabled=True)

    length = player.play("listening")
    await speakers_started(speakers, 1)
    await speakers[0].finished.wait()

    assert length == duration_s("listening")
    assert (speakers[0].rate, speakers[0].target) == (CHIME_RATE, "speakers")
    assert speakers[0].written == render("listening")
    await player.close()


async def test_a_disabled_player_plays_nothing(speakers: Speakers) -> None:
    player = Chimes("speakers", enabled=False)

    assert player.play("error") == 0.0
    await player.close()

    assert not speakers


async def test_a_new_chime_cuts_off_the_one_playing(speakers: Speakers) -> None:
    player = Chimes("", enabled=True)
    player.play("listening")
    await speakers_started(speakers, 1)
    await speakers[0].finished.wait()

    player.play("idle")
    await speakers_started(speakers, 2)
    await speakers[1].finished.wait()

    assert speakers[0].aborted
    assert speakers[1].written == render("idle")
    await player.close()
    assert speakers[1].aborted


async def speakers_started(speakers: Speakers, count: int) -> None:
    for _ in range(1000):
        if len(speakers) >= count:
            return

        await asyncio.sleep(0)

    raise AssertionError(f"only {len(speakers)} speakers started")


async def test_an_audio_error_is_logged_not_raised(
    speakers: Speakers, caplog: pytest.LogCaptureFixture
) -> None:
    speakers.fail = True
    player = Chimes("", enabled=True)

    with caplog.at_level(logging.WARNING):
        player.play("error")
        for _ in range(1000):
            if caplog.text:
                break

            await asyncio.sleep(0)

    assert "Could not play the error chime: pw-play exited with code 1" in caplog.text
    await player.close()
