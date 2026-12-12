"""Decoding uploads to samples: beni-voice's recordings as they are, the rest through ffmpeg."""

import io
import struct
import unittest
import wave
from unittest import mock

import numpy as np
import numpy.typing as npt

from beni_transcription.engine import AudioError, decode_audio

SAMPLE_RATE = 16_000
# Half a second of a 440 Hz tone.
TONE = (np.sin(2 * np.pi * 440 * np.arange(SAMPLE_RATE // 2) / SAMPLE_RATE) * 8000).astype(np.int16)


class DecodeAudioTest(unittest.TestCase):
    def test_reads_a_recording_of_beni_voice_without_starting_ffmpeg(self) -> None:
        with mock.patch(
            "beni_transcription.engine.subprocess.run", side_effect=AssertionError("ffmpeg started")
        ):
            samples = decode_audio(make_wav(TONE), SAMPLE_RATE)

        np.testing.assert_array_equal(samples, TONE)

    def test_leaves_a_wav_without_a_data_size_to_ffmpeg(self) -> None:
        wav = bytearray(make_wav(TONE))
        data = wav.index(b"data")
        # A writer that streams its output cannot go back to fill in the size.
        wav[data + 4 : data + 8] = struct.pack("<I", 0)

        np.testing.assert_array_equal(decode_audio(bytes(wav), SAMPLE_RATE), TONE)

    def test_leaves_a_truncated_wav_to_ffmpeg(self) -> None:
        wav = make_wav(TONE)[:-3]

        np.testing.assert_array_equal(decode_audio(wav, SAMPLE_RATE), TONE[:-2])

    def test_leaves_other_rates_to_ffmpeg(self) -> None:
        samples = decode_audio(make_wav(TONE, rate=8_000), SAMPLE_RATE)

        self.assertEqual(samples.size, 2 * TONE.size)

    def test_rejects_a_file_that_is_not_audio(self) -> None:
        with self.assertRaises(AudioError):
            decode_audio(b"this is not audio", SAMPLE_RATE)


def make_wav(samples: npt.NDArray[np.int16], rate: int = SAMPLE_RATE) -> bytes:
    """A mono 16-bit WAV, as beni-voice records it at 16 kHz."""
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(samples.tobytes())
    return buffer.getvalue()


if __name__ == "__main__":
    unittest.main()
