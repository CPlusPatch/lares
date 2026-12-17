"""The `Info` each Wyoming service answers a `Describe` with."""

from collections.abc import Iterable
from importlib.metadata import version

from wyoming.info import AsrModel, AsrProgram, Attribution, Info, TtsProgram, TtsVoice

from lares_models import HF_URL
from lares_speech.models import SpeechModel

ATTRIBUTION = Attribution(name="Lares", url="https://github.com/CPlusPatch/lares")


def stt_info(spec: SpeechModel) -> Info:
    return Info(
        asr=[
            AsrProgram(
                name="lares-stt",
                attribution=ATTRIBUTION,
                installed=True,
                description="Lares speech-to-text",
                version=version("lares-speech"),
                models=[
                    AsrModel(
                        name=spec.name,
                        attribution=Attribution(name=spec.repo, url=f"{HF_URL}/{spec.repo}"),
                        installed=True,
                        description=spec.name,
                        version=spec.revision,
                        languages=list(spec.languages),
                    )
                ],
            )
        ]
    )


def tts_info(specs: Iterable[SpeechModel]) -> Info:
    return Info(
        tts=[
            TtsProgram(
                name="lares-tts",
                attribution=ATTRIBUTION,
                installed=True,
                description="Lares text-to-speech",
                version=version("lares-speech"),
                voices=[
                    TtsVoice(
                        name=spec.name,
                        attribution=Attribution(name=spec.repo, url=f"{HF_URL}/{spec.repo}"),
                        installed=True,
                        description=spec.name,
                        version=spec.revision,
                        languages=list(spec.languages),
                    )
                    for spec in specs
                ],
                supports_synthesize_streaming=True,
            )
        ]
    )
