# beni-voice

A voice assistant for the Twake.ai workplace, embodied by the Beni robot. The spec is issue #1.

## Layout

- `src/`: the assistant, in TypeScript.
  - `src/conversation/` is the conversation core: the turn state machine and the ports it depends on.
  - `src/adapters/` connects the ports to ffmpeg, the transcription service, `say`, ffplay and the terminal.
- `beni-voice.config.json`: the assistant's non-secret settings.
- `transcription/`: the local speech-to-text service, in Python.
- `scripts/selftest.sh`: the integration self-test against real local services.

## Echo turn

The assistant runs in the terminal. For now, Beni repeats what it understood.

- The presenter presses Enter, speaks, and presses Enter again.
- The recording stays in memory and goes to the transcription service.
- Beni repeats the transcript out loud with macOS `say`, in the voice of the session language, on the Mac speaker.
- When the transcript is empty or unusable, Beni says it did not understand.

### Prerequisites

- Node 22.18 or later, which runs the TypeScript sources directly.
- ffmpeg, which comes with ffplay: `brew install ffmpeg`. ffmpeg records the default input device, and ffplay plays Beni's voice from memory.
- The macOS voices Thomas (French) and Samantha (English).
- The transcription service, running (see below).
- Microphone access for your terminal app. macOS asks for it on first use, and System Settings > Privacy & Security > Microphone changes it.

### Run

```sh
npm install
npm start
```

At startup, beni-voice checks ffmpeg, the voice of the session language, the transcription service and the microphone. Whatever is missing is reported with how to fix it.

- Enter starts listening, as soon as the microphone is open, and Enter again ends the question.
- While the presenter speaks, beni-voice asks the transcription service to stay warm, so that a question asked after a pause is transcribed as fast as one asked right after another. The turn never waits for this request. A failure is logged as `keep_warm_failed`. A service without warm periods, as another OpenAI-compatible service may be, is logged as `keep_warm_unavailable`.
- Each turn shows what Beni heard and said. It also shows how long recording, transcription and synthesis took, and the first audio: the time from the end of the question until the answer's audio is handed to ffplay.
- Ctrl-C stops any recording and quits.

`say` can only write audio to a file. Each answer goes through one file in a private temporary folder, deleted as soon as it is read, and the folder is removed on exit.

On an M4 Pro, `say` takes 1.2 to 1.7 s to synthesize a 2 s sentence, the largest share of the time to first audio. ffplay then adds 0.3 to 0.4 s per answer, part of it before the first sound, which the first audio does not include.

### Configuration

`beni-voice.config.json` holds the settings, and an environment variable overrides each one:

- `language`, or `BENI_LANGUAGE`: the session language, `fr` or `en`. It selects Beni's voice and spoken messages.
- `transcription.url`, or `BENI_TRANSCRIPTION_URL`: the base URL of the transcription service.
- `logLevel`, or `BENI_LOG_LEVEL`: `info`, `warn` or `error`. Logs go to stderr as JSON lines. They carry metadata only, such as phases, durations and statuses, never what was said.

```sh
BENI_LANGUAGE=en npm start
```

### Checks

```sh
npm run check
```

It runs the type check, ESLint, Prettier and the unit tests. The unit tests drive the conversation core through its ports, with fakes and a fake clock, and the transcription client against a fake service.

The end-to-end tests need the transcription service running, and they use the microphone:

```sh
npm run e2e
```

- A French and an English question, spoken by `say` in place of the microphone, go through the real transcription service, `say` and ffplay. Beni must say back the key words, and the logs must not contain them.
- The real `beni-voice` command starts, records 1.5 s from the microphone, answers, and quits cleanly on Ctrl-C, leaving no ffmpeg process and no temporary folder.
- When its microphone capture dies during a question, the command reports it and Beni says it did not understand.
- Without ffmpeg, or without a reachable transcription service, the command refuses to start and says how to fix it.
- After 15 s of idle each time, three French questions of 2 to 5 s go through the conversation core and the real transcription client. Each must be transcribed in under 0.3 s from the end of its recording.

They take about two minutes. ffplay plays to a silent audio driver during these tests, so nothing is heard. A missing microphone permission is not covered, as a test cannot revoke it.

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
  - Any format ffmpeg reads is accepted, up to 25 MiB and 120 s. A whole WAV that is already 16 kHz mono 16-bit, as beni-voice records it, is read without starting ffmpeg, which saves about 0.1 s.
  - `language` is optional, for example `fr`, `en` or `fr-FR`. The model always detects the spoken language by itself, so this field cannot steer it and there is no default language. The field is only checked against the 25 languages the model knows.
  - `response_format` can only be `json`. Other fields, such as `model`, are ignored.
  - Errors answer `{"error": {"message": "..."}}`, with status 400, 411, 413 or 500.
- `POST /warm`, with an empty body, opens a warm period and answers `{"status": "warm", "seconds": 60}`. Until the next transcription request, or for 60 s, the service runs a silent inference of 0.25 s about every 0.5 s, between requests, so never at the same time as a transcription. Outside a warm period it runs none. A silent inference that fails ends the warm period, and the service goes on. beni-voice calls this route when recording starts.

```sh
curl -F file=@question.wav -F language=fr http://127.0.0.1:8765/v1/audio/transcriptions
```

On an M4 Pro, a 2 to 4 s question takes 0.1 to 0.2 s when requests follow each other. After some idle seconds the GPU slows down, and the next request takes 0.4 to 1.1 s. With a warm period opened while the presenter speaks, a 2 to 5 s question asked after 15 s of idle took 0.11 to 0.14 s in the end-to-end test.

### Checks

```sh
cd transcription
uv run ruff check && uv run ruff format --check && uv run mypy
uv run python -m unittest discover -s tests
```

The unit tests drive warm periods with a fake clock and a fake silent inference.

## Self-test

```sh
scripts/selftest.sh
```

It needs uv, ffmpeg, curl, jq, lsof, npm, microphone access, and macOS `say` with the voices Thomas (French) and Samantha (English). It starts the transcription service on port 18765, or on `BENI_SELFTEST_TRANSCRIPTION_PORT`, and checks the following:

- the service listens on 127.0.0.1 only;
- it transcribes a French and an English question spoken by `say`, with their key words;
- once warm, it transcribes the French question in under 0.5 s;
- `POST /warm` opens a warm period, which a transcription ends;
- after 15 s of idle, with a warm period opened 3 s before, it transcribes the French question in under 0.3 s; without one, the self-test only reports the time, for reference;
- it rejects unusable requests with a clear error;
- the assistant's end-to-end tests pass against it (`npm run e2e`, above);
- its log carries no transcript text.

The synthetic test audio goes to a temporary folder that the self-test deletes on exit.
