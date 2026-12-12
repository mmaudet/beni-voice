# beni-voice

A voice assistant for the Twake.ai workplace, embodied by the Beni robot. The spec is issue #1.

## Layout

- `transcription/`: the local speech-to-text service, in Python.
- `scripts/selftest.sh`: the integration self-test against real local services.

## Transcription service

The service transcribes speech on the Mac with [parakeet-mlx](https://github.com/senstella/parakeet-mlx) and the `mlx-community/parakeet-tdt-0.6b-v3` model. The model knows 25 European languages, French and English included, and detects the spoken language by itself. Audio never leaves the machine and is never written to disk.

### Prerequisites

- An Apple silicon Mac.
- [uv](https://docs.astral.sh/uv/) and ffmpeg: `brew install uv ffmpeg`.

### Setup

Setup needs the network once.

- On first run, uv installs Python 3.14 and the dependencies pinned in `transcription/uv.lock`.
- This command downloads the model (2.3 GB, at a pinned revision) into the local Hugging Face cache:

```sh
uv run --project transcription beni-transcription download
```

After setup, the service runs without network access.

### Run

```sh
uv run --project transcription beni-transcription serve
```

The service loads the model from the cache without network access and warms it up. Then it listens on `http://127.0.0.1:8765`; use `--port` to change the port. It handles one request at a time. Its log carries metadata only, such as durations and statuses, never transcripts.

### API

- `GET /health` answers `{"status": "ok", "model": "..."}` once the model is loaded and warm.
- `POST /v1/audio/transcriptions` follows OpenAI's transcription API. It takes a `multipart/form-data` form with the audio in `file`, and answers `{"text": "..."}`.
  - Any format ffmpeg reads is accepted, up to 25 MiB and 120 s.
  - `language` is optional, for example `fr`, `en` or `fr-FR`. The model always detects the spoken language by itself, so this field cannot steer it and there is no default language. The field is only checked against the 25 languages the model knows.
  - `response_format` can only be `json`. Other fields, such as `model`, are ignored.
  - Errors answer `{"error": {"message": "..."}}`, with status 400, 411, 413 or 500.

```sh
curl -F file=@question.wav -F language=fr http://127.0.0.1:8765/v1/audio/transcriptions
```

On an M4 Pro, a 2 to 4 s question takes 0.1 to 0.2 s when requests follow each other. The first request after idle seconds takes 0.4 to 1.1 s, which is the usual case between push-to-talk turns.

### Checks

```sh
cd transcription
uv run ruff check && uv run ruff format --check && uv run mypy
```

## Self-test

```sh
scripts/selftest.sh
```

It needs uv, ffmpeg, curl, jq, lsof and macOS `say` with the voices Thomas (French) and Samantha (English). It starts the transcription service on port 18765, or on `BENI_SELFTEST_TRANSCRIPTION_PORT`, and checks the following:

- the service listens on 127.0.0.1 only;
- it transcribes a French and an English question spoken by `say`, with their key words;
- once warm, it transcribes the French question in under 0.5 s;
- it rejects unusable requests with a clear error;
- its log carries no transcript text.

The synthetic test audio goes to a temporary folder that the self-test deletes on exit.
