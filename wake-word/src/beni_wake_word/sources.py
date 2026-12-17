"""What the recipe downloads, pinned to a revision and a checksum.

The speech that trains the model is made on this Mac with `say` and Piper. The downloads are the
trainer's pretrained encoders, the text of the sentences that the voices read, the Piper voices, and
the noise and the room impulse responses that the trainer mixes into the clips. Each one goes to a
folder of its own in the cache, and is checked against the pinned SHA-256 before anything reads it.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from beni_wake_word.languages import Lang

Split = Literal["train", "dev"]

FLEURS_REVISION = "70bb2e84b976b7e960aa89f1c648e09c59f894dd"
PIPER_REVISION = "58a8b9408e89ae616f72cdef2df05ebce43aa58d"


@dataclass(frozen=True)
class PinnedFile:
    """A file that is downloaded whole: where from, what it must be, and its license."""

    folder: str
    filename: str
    url: str
    sha256: str
    size: int
    license: str


ENCODERS = PinnedFile(
    folder="encoders-v2.0.0",
    filename="encoders.tar.gz",
    url="https://github.com/livekit/livekit-wakeword/releases/download/v2.0.0/encoders.tar.gz",
    sha256="a13a83c34752f6e1c20c47f1b048c02217f6d147ee721ea101eb58e59d4922e7",
    size=37_490_513,
    license="Apache-2.0 (livekit-wakeword)",
)


def _fleurs(lang: Lang, split: Split, sha256: str, size: int) -> PinnedFile:
    """The transcripts of one split of FLEURS, text only: the recipe never loads its audio."""
    locale = {"fr": "fr_fr", "en": "en_us"}[lang]
    return PinnedFile(
        folder=f"fleurs-{lang}-{split}",
        filename=f"{split}.tsv",
        url=(
            f"https://huggingface.co/datasets/google/fleurs/resolve/{FLEURS_REVISION}"
            f"/data/{locale}/{split}.tsv"
        ),
        sha256=sha256,
        size=size,
        license="CC BY 4.0 (FLEURS)",
    )


FLEURS_TEXTS: dict[tuple[Lang, Split], PinnedFile] = {
    ("fr", "train"): _fleurs(
        "fr", "train", "3df668c3b9b4101cc3e3d8f3024b311ccfd2e9a8c8f910b3efedc27fd4219a0f", 2_064_047
    ),
    ("fr", "dev"): _fleurs(
        "fr", "dev", "3e0b792358c1cb4a426fe1c18fc1571d5406b390d738a2ed1bfd3c8b9d28de44", 180_518
    ),
    ("en", "train"): _fleurs(
        "en", "train", "3ccfc83672cc03a835143e325abb38b4163e3a21725bc1a7d1165bc309b95852", 1_414_907
    ),
    ("en", "dev"): _fleurs(
        "en", "dev", "9d57ee7e91e9d4c92edb39f6bbea668ef8dc2a3ff96eb510d5580b2ad05d17ec", 213_065
    ),
}


@dataclass(frozen=True)
class PiperSpec:
    """A Piper voice, with what its model card says about its license and how the recipe uses it.

    `holdout_every`: every Nth speaker (the speakers 0, N, 2N and so on) is kept out of training,
    for the held-out measurement. None means that the whole voice trains. `test_only` voices are
    never trained on. `speakers` names the speakers that may be used, by the names of the voice's
    speaker map: None means all of them.
    """

    name: str
    lang: Lang
    path: str
    onnx_sha256: str
    onnx_size: int
    json_sha256: str
    json_size: int
    license: str
    holdout_every: int | None = None
    test_only: bool = False
    speakers: tuple[str, ...] | None = None

    def _pinned(self, filename: str, sha256: str, size: int) -> PinnedFile:
        return PinnedFile(
            folder=f"piper-{self.name}",
            filename=filename,
            url=(
                f"https://huggingface.co/rhasspy/piper-voices/resolve/{PIPER_REVISION}"
                f"/{self.path}/{filename}"
            ),
            sha256=sha256,
            size=size,
            license=self.license,
        )

    @property
    def model_file(self) -> PinnedFile:
        return self._pinned(f"{self.name}.onnx", self.onnx_sha256, self.onnx_size)

    @property
    def config_file(self) -> PinnedFile:
        return self._pinned(f"{self.name}.onnx.json", self.json_sha256, self.json_size)


PIPER_VOICES = (
    PiperSpec(
        name="fr_FR-mls-medium",
        lang="fr",
        path="fr/fr_FR/mls/medium",
        onnx_sha256="0ed223f78466917f2bae05ee90096ce69ab1fdeb251f55590d0e7422d234e162",
        onnx_size=76_733_750,
        json_sha256="252b0b0a6e4cc4949e23eccb956f9c779986c32f934f2f7e2191e5fdc2edca61",
        json_size=7_036,
        license="CC BY 4.0 (Multilingual LibriSpeech, OpenSLR 94)",
        holdout_every=10,
    ),
    PiperSpec(
        name="fr_FR-siwis-medium",
        lang="fr",
        path="fr/fr_FR/siwis/medium",
        onnx_sha256="b1d946fd68d0347155fa59bce0a018924abbef3c1561181db45ca463d83963ef",
        onnx_size=63_221_984,
        json_sha256="3b3efdbcdcae930c40d8255527170ec5c87bf05e510b67f53d75fd028df40f43",
        json_size=6_369,
        license="CC BY 4.0 (SIWIS)",
    ),
    PiperSpec(
        name="fr_FR-upmc-medium",
        lang="fr",
        path="fr/fr_FR/upmc/medium",
        onnx_sha256="5fb1f33170653efe62f5d209d7c89743c5402e24e6010cb0b66cd39ec836e315",
        onnx_size=76_753_841,
        json_sha256="ee6df9a4ee72b042c0f8dc666bf3045c8a0c126c71b7bc5e45d2c61bcbdf8954",
        json_size=6_307,
        license="CC BY-SA 4.0 (UPMC Jessica and Pierre)",
    ),
    PiperSpec(
        name="fr_FR-gilles-low",
        lang="fr",
        path="fr/fr_FR/gilles/low",
        onnx_sha256="5cd711846720e261c2a176f6924c198a7424d0a75dd4b0a5357a5fb9cb739285",
        onnx_size=63_104_526,
        json_sha256="5a47cc0789e91267d17666bbec842dd92950669271a09023eb6970ee364cf88a",
        json_size=4_158,
        license="CC0 (French single speaker speech dataset)",
        test_only=True,
    ),
    PiperSpec(
        name="en_US-libritts_r-medium",
        lang="en",
        path="en/en_US/libritts_r/medium",
        onnx_sha256="10bb85e071d616fcf4071f369f1799d0491492ab3c5d552ec19fb548fac13195",
        onnx_size=78_580_914,
        json_sha256="b471dc60d2d8335e819c393d196d6fbf792817f40051257b269878505bc9afb3",
        json_size=20_123,
        license="CC BY 4.0 (LibriTTS-R)",
        holdout_every=15,
    ),
    PiperSpec(
        name="en_GB-vctk-medium",
        lang="en",
        path="en/en_GB/vctk/medium",
        onnx_sha256="fc3d92d266b1a6c03af2a38215e0eee430ca7fb360f641d7c3dcb17c7670c0f3",
        onnx_size=76_972_979,
        json_sha256="8cc5a7678bf893c35cb6fde5d0812fb7e2b63e1eef54db250afd525277471f2d",
        json_size=8_061,
        license="CC BY 4.0 (VCTK)",
        holdout_every=10,
    ),
    PiperSpec(
        name="en_US-arctic-medium",
        lang="en",
        path="en/en_US/arctic/medium",
        onnx_sha256="9b803538c3d507a8cc74d8df2361419ddd8101a4927b6c6765f86d5dd9fa65a4",
        onnx_size=76_786_611,
        json_sha256="732249ec179685eddad8dcf03ee5514cd80325aebe6103e95ff63561a2194b4d",
        json_size=6_610,
        # The model card gives the CMU license for these seven speakers, and no license for the
        # eleven others, which the recipe leaves out.
        license="CMU ARCTIC license (the seven speakers of the original corpus)",
        speakers=("awb", "bdl", "clb", "jmk", "ksp", "rms", "slt"),
    ),
)


@dataclass(frozen=True)
class HubTree:
    """The files of a dataset on the Hugging Face Hub that match the patterns, at one revision.

    `digest` is the SHA-256 of the sorted lines "<sha256>  <path>" of those files: it pins every
    file with a single value.
    """

    folder: str
    repo: str
    revision: str
    patterns: tuple[str, ...]
    files: int
    size: int
    digest: str
    license: str


MUSAN_NOISE = HubTree(
    folder="musan-noise",
    repo="FluidInference/musan",
    revision="3edcfdf89b56dbe6a395ff29f9c29489e03d1321",
    patterns=("noise/**/*.wav",),
    files=774,
    size=584_547_646,
    digest="81d6b5fe1a10e6963dc1a34e949d0c44be3f7275e3a034979d875ca96ba69a12",
    license="CC BY 4.0 (MUSAN noise, OpenSLR 17)",
)

DNS_NOISE = HubTree(
    folder="dns-noise",
    repo="humanify/DNS-Noise",
    revision="1c567cf9d5b9fbadce64ad2f17f7dfd4e2948cf8",
    patterns=("noise/data_000005.parquet", "noise/data_000011.parquet"),
    files=2,
    size=279_203_299,
    digest="b1c0b8f7cb012c5ce9b2d1c2d91594055146fcb1efdb2609350df044c65b24ca",
    license="CC BY 4.0 (Microsoft DNS Challenge noise, AudioSet part)",
)

# The simulated room impulse responses of Ko et al., "A Study on Data Augmentation of Reverberant
# Speech for Robust Speech Recognition" (ICASSP 2017): 200 rooms of each of three sizes, with 100
# responses to each room. The page of the resource, openslr.org/26, gives the license.
SIM_RIR = PinnedFile(
    folder="sim-rir-16k",
    filename="sim_rir_16k.zip",
    url="https://www.openslr.org/resources/26/sim_rir_16k.zip",
    sha256="7a2c2e78ce03302bc7dfc1bd5a8a737b21d0776e89b9015f6e2e42300212f731",
    size=178_818_025,
    license="Apache 2.0 (OpenSLR SLR26, simulated room impulse responses)",
)

# What the filter of the noise needs. Silero VAD is the model that beni-voice runs, from the same
# commit of its v6.3 release, and the labels are AudioSet's, for the clips of the DNS noise.
SILERO_VAD = PinnedFile(
    folder="silero-vad-v6.3",
    filename="silero_vad.onnx",
    url=(
        "https://raw.githubusercontent.com/snakers4/silero-vad/"
        "63d4a2a7bfce8cd9bb39ed8fa0afcb5236d73e01/src/silero_vad/data/silero_vad.onnx"
    ),
    sha256="f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31",
    size=2_204_103,
    license="MIT (Silero VAD)",
)
AUDIOSET_SEGMENTS = PinnedFile(
    folder="audioset-segments",
    filename="unbalanced_train_segments.csv",
    url=(
        "https://storage.googleapis.com/us_audioset/youtube_corpus/v1/csv/"
        "unbalanced_train_segments.csv"
    ),
    sha256="bb2dfd5e4f1ced39db9480633c510f813d7899f4b7472aa83a411b4a43a12698",
    size=101_468_408,
    license="CC BY 4.0 (AudioSet, Google)",
)
