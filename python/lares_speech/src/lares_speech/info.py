"""The `Info` each Wyoming service answers a `Describe` with."""

from importlib.metadata import version

from wyoming.info import AsrProgram, Attribution, Info, TtsProgram

ATTRIBUTION = Attribution(name="Lares", url="https://github.com/CPlusPatch/lares")


def stt_info() -> Info:
    return Info(
        asr=[
            AsrProgram(
                name="lares-stt",
                attribution=ATTRIBUTION,
                installed=True,
                description="Lares speech-to-text",
                version=version("lares-speech"),
                models=[],
            )
        ]
    )


def tts_info() -> Info:
    return Info(
        tts=[
            TtsProgram(
                name="lares-tts",
                attribution=ATTRIBUTION,
                installed=True,
                description="Lares text-to-speech",
                version=version("lares-speech"),
                voices=[],
            )
        ]
    )
