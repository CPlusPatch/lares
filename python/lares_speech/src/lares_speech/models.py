"""The speech models Lares pins, and their Hugging Face provenance."""

from dataclasses import dataclass

from lares_models import ModelFile, ModelSpec, hugging_face_url


@dataclass(frozen=True)
class SpeechModel(ModelSpec):
    repo: str
    revision: str
    languages: tuple[str, ...]


def _speech_model(
    *,
    name: str,
    kind: str,
    repo: str,
    revision: str,
    files: tuple[ModelFile, ...],
    languages: tuple[str, ...],
) -> SpeechModel:
    return SpeechModel(
        name=name,
        kind=kind,
        url=hugging_face_url(repo, revision),
        files=files,
        repo=repo,
        revision=revision,
        languages=languages,
    )


PARAKEET_V3 = _speech_model(
    name="parakeet-tdt-0.6b-v3-int8",
    kind="stt",
    repo="csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
    revision="47ae16ffe8296c615b38407145d645adf5f9e8c0",
    files=(
        ModelFile(
            "encoder.int8.onnx",
            "269c3819b33395c9a85b68afa6378d76cb52ccb2f38cb9e657285c23e0a1ebe8",
            653312901,
        ),
        ModelFile(
            "decoder.int8.onnx",
            "0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5",
            11845274,
        ),
        ModelFile(
            "joiner.int8.onnx",
            "cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98",
            6355277,
        ),
        ModelFile(
            "tokens.txt",
            "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d",
            93939,
        ),
    ),
    languages=(
        *("bg", "cs", "da", "de", "el", "en", "es", "et", "fi", "fr", "hr", "hu", "it"),
        *("lt", "lv", "mt", "nl", "pl", "pt", "ro", "ru", "sk", "sl", "sv", "uk"),
    ),
)

JARVIS_HIGH = _speech_model(
    name="jarvis-high",
    kind="tts",
    repo="jgkawell/jarvis",
    revision="37f8763122312665f091d1fc760abaf1f79b02cc",
    files=(
        ModelFile(
            "en/en_GB/jarvis/high/jarvis-high.onnx",
            "9791877d9c099fabbf30be2825e011451c39b3431e21e81e866f5b6507e72993",
            114199011,
        ),
        ModelFile(
            "en/en_GB/jarvis/high/jarvis-high.onnx.json",
            "d0b8772d81c1da2fcdfd79e90bff027f46f040450e1deb89b43a9f6b1946c5a7",
            7262,
        ),
    ),
    languages=("en",),
)
