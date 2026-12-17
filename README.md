# beni-voice

beni-voice is a French and English voice assistant embodied by the Mondo Beni robot. Beni answers free questions out loud, in one to three short sentences, knows the date, the time and its default city, and reads the presenter's sources when a question is about them: the presenter's Twake.ai calendar, mail and chat, which it only reads, the weather from MET Norway, which needs no key, and, once its key is in place, the web, which it searches with Staan. beni-voice runs on a Mac next to the robot: the speech is transcribed on the Mac, the answers come from Qwen, which Scaleway serves in the EU, and Beni speaks through the robot's speaker or the Mac's.

The specs are GitHub issues: [#1](https://github.com/mmaudet/beni-voice/issues/1) for v1, [#81](https://github.com/mmaudet/beni-voice/issues/81) for the general assistant and [#82](https://github.com/mmaudet/beni-voice/issues/82) for hands-free listening. The first sections below say what beni-voice does with the robot, where it stands and what comes next; the rest is the reference, from the layout of the code to the self-test.

## How it works

A question goes through these steps. The recording, the transcription, Phonon and the playback run on the Mac; the language model, Gradium and the Twake services are online.

1. The presenter says "Hé Beni", or presses Enter, and speaks. ffmpeg records the Mac's microphone, in frames of 32 ms: the question stays in memory, and what comes before the wake word is dropped (see [Hands-free listening](#hands-free-listening)).
2. The transcription service transcribes the question with parakeet-mlx. The audio never leaves the Mac and is never written to disk.
3. The language model, Qwen through LINAGORA's OpenAI-compatible API, answers, and reads the active sources through their tools when the question is about them. Twake Calendar, Mail and Chat are read through their MCP servers, which mcp-twake-ai starts, and the weather and the web through an MCP server of beni-voice's own each, in each case only with the tools that beni-voice allows, each of which its server marks as read-only.
4. beni-voice keeps what Beni can say: whole sentences, at most three and 200 characters.
5. The first voice that can renders the answer: Phonon, a local speech server, then Gradium's API, then macOS `say`.
6. Beni says it on the Mac's speaker, or on the robot, whose daemon fetches the audio from beni-voice.

```mermaid
flowchart LR
  mic[Mac microphone] --> stt[Transcription, on the Mac]
  stt --> llm[Qwen on Scaleway]
  llm <--> sources[Sources: Twake Calendar, Mail and Chat, the weather and the web, read only]
  llm --> voices[Voices: Phonon, Gradium, say]
  voices --> speaker[Mac speaker or Beni's speaker]
```

## Beni and beni-voice

beni-voice drives the robot through the [oh-my-beni](https://github.com/NJU-SOARLAB/oh-my-beni) daemon's local HTTP API, and uses only the robot's voice and LEDs: it never moves the robot. It calls six routes:

- `POST /api/voice/say`, with the daemon's `http` TTS provider: the daemon fetches the answer's WAV from beni-voice's TTS endpoint and plays it on the robot's speaker.
- `POST /api/voice/cancel`, when the presenter stops Beni while it speaks.
- `POST /api/led/pixels`, a soft white while Beni waits for "Hé Beni", blue while it listens and amber while it thinks, and `POST /api/led/preset`, `auto` while Beni speaks, which hands the LEDs to the daemon's voice animations, and `off` at idle and while hands-free listening is muted.
- `POST /api/safety`, which turns off the speech body sway before each answer, and `GET /api/state`, which reads that setting back and the body's mode: while the robot is paused or faulted, beni-voice leaves its LEDs alone.

So far, beni-voice has run against the daemon's mock robot only (see [Robot output](#robot-output)).

## What beni-voice needs from the robot

To run on the real Beni, and to listen hands-free next to it, beni-voice needs:

- Test access to the SDK, with the matching test builds of the Mondo app and of the firmware, to run beni-voice on the real robot ([#77](https://github.com/mmaudet/beni-voice/issues/77)).
- A stream of the robot's microphone. Beni listens with the Mac's microphone today, so the presenter has to stay near the Mac.
- Echo cancellation of the robot's own speaker, so that "Hé Beni" can interrupt Beni while it speaks through the robot, without Beni's own voice waking it ([#93](https://github.com/mmaudet/beni-voice/issues/93)).
- A look, next to the robot, at the soft white that Beni shows while it waits for "Hé Beni", which has not been seen on real LEDs: it is a quarter of the daemon's `warm_white` preset, set as pixels. The same look settles the order of the channels in a pixel, red first as the daemon's `pack_rgbw` has it, where the documentation of its ROS 2 bridge says white first (see [Robot output](#robot-output), [#77](https://github.com/mmaudet/beni-voice/issues/77) and [#92](https://github.com/mmaudet/beni-voice/issues/92)).

## Status

As of 2026-12-17:

- The whole turn works on the Mac, in French and in English: the transcription, the answers, the three voices, and the read-only Twake Calendar, Mail and Chat, which the config turns on and off one by one (v1, [#1](https://github.com/mmaudet/beni-voice/issues/1)).
- Beni presents itself as a voice assistant, and knows the weekday, the date, the time and the default city ([#85](https://github.com/mmaudet/beni-voice/issues/85)). It starts without a source whose server does not start, and says that it cannot consult it ([#84](https://github.com/mmaudet/beni-voice/issues/84)).
- Beni can answer the weather from MET Norway, with the places of GeoNames ([#86](https://github.com/mmaudet/beni-voice/issues/86)), and search the web with Staan ([#87](https://github.com/mmaudet/beni-voice/issues/87)), each through a small MCP server of beni-voice's own that only reads. The weather needs no key, and was checked against the real MET Norway on 2026-12-17 (see [Weather](#weather)). The web is off until Staan's key is in the Keychain, where the presenter put it on 2026-12-17, and it was checked against the real Staan that day: its end-to-end test passes, and a search answered with five results and their excerpts in 0.9 s. What a search with excerpts is billed, and the status that Staan answers once the credits run out, are not checked yet (see [Web](#web) and [Staan key](#staan-key)).
- The robot output works against the daemon's mock robot. The real robot waits for the SDK's test access ([#77](https://github.com/mmaudet/beni-voice/issues/77)).
- For hands-free listening, Enter starts the question and Silero VAD ends it after 0.8 s of silence, so one press is enough ([#89](https://github.com/mmaudet/beni-voice/issues/89)). The terminal reads keys one by one, and the wake word engine is chosen: livekit-wakeword, run in Node, trained on synthetic voices only ([#90](https://github.com/mmaudet/beni-voice/issues/90)).
- The recipe that trains the "Hé Beni" model on the Mac is in the repo: `npm run wake-word-model` (see [Wake word model](#wake-word-model), [#102](https://github.com/mmaudet/beni-voice/issues/102)). Its first full run, on 2026-12-16, gave a model that wakes on 89 % of the test phrases, said by synthetic voices that it never heard, with no false wake-up in 3.9 h of sentences.
- beni-voice loads that model as it starts: Beni waits for "Hé Beni", listens to the question that follows without a key press, and the M key mutes that (see [Hands-free listening](#hands-free-listening), [#92](https://github.com/mmaudet/beni-voice/issues/92)). Only synthetic voices have said the phrase to it so far: no person, no room and not the robot's microphone.
- Each pull request runs the check on GitHub Actions ([#101](https://github.com/mmaudet/beni-voice/issues/101)). The end-to-end tests and the self-test run on the Mac (see [Checks](#checks)).

## Roadmap

Each item is a GitHub issue, and its spec says why and how.

- **General assistant ([#81](https://github.com/mmaudet/beni-voice/issues/81)):** what is left of the web ([#87](https://github.com/mmaudet/beni-voice/issues/87)) is two checks against Staan: whether a search with excerpts is billed as Web Search for AI, which is two credits, and the status that Staan answers once the credits run out (see [Web](#web)). The presenter signs up for Staan's free credits without writing to Staan, accepts its US fallback, and reads its terms, which must allow reading results aloud in public demos (see [Staan key](#staan-key)).
- **Hands-free listening ([#82](https://github.com/mmaudet/beni-voice/issues/82)):** Beni starts listening on "Hé Beni", with a model that each Mac trains from the repo's recipe ([#102](https://github.com/mmaudet/beni-voice/issues/102), see [Wake word model](#wake-word-model)), and the M key mutes that ([#92](https://github.com/mmaudet/beni-voice/issues/92)). What is left is to try it with a real voice, and to interrupt Beni with "Hé Beni" ([#93](https://github.com/mmaudet/beni-voice/issues/93)). Enter keeps working throughout. Everything runs on the Mac, and the audio heard before the wake word is neither kept nor sent.
- **Closing v1 ([#1](https://github.com/mmaudet/beni-voice/issues/1)):** the presenter's acceptance run on the Mac, with the real Twake account ([#9](https://github.com/mmaudet/beni-voice/issues/9)), and the check of the robot output next to the real robot, once the SDK's test access is granted ([#77](https://github.com/mmaudet/beni-voice/issues/77)).
- **Later:** follow-up questions without the wake word; Apple's echo cancellation on the Mac, if false wake-ups stay too frequent; the twake-harness assistant over Matrix, as v2.

beni-voice only reads: sending, replying, creating or deleting stays out of scope, and so does moving the robot.

## License

beni-voice is licensed under the [Apache License 2.0](LICENSE). The models, voices and data that it downloads keep their own licenses, such as Phonon's French model, under CC BY-NC 4.0 (see [Phonon server](#phonon-server)), and the voices and noise of the wake word recipe (see [Downloads and licenses](#downloads-and-licenses)). The weather is based on data from MET Norway, under the Norwegian Licence for Open Government Data 2.0 and Creative Commons 4.0 BY (see [Weather](#weather)), and its places come from GeoNames, which the repo holds as a list, under Creative Commons 4.0 BY (see [Places](#places)).

## Layout

- `src/`: the assistant, in TypeScript.
  - `src/conversation/` is the conversation core: the turn state machine, the ports it depends on and the declaration of the sources that Beni reads (see [Sources](#sources)).
  - `src/adapters/` connects the ports to ffmpeg, Silero VAD, the wake word model, the transcription service, the language model's API, the MCP servers of Twake, the Keychain, Phonon, Gradium, `say`, ffplay, the robot's daemon and the terminal.
  - `src/servers/` is the code of the MCP servers that beni-voice runs itself, for the sources that no existing server covers, what they share to start, to serve read-only tools over stdio with the MCP SDK, to read their settings from the environment and to read a service's JSON, and the weather and web servers (see [Weather](#weather) and [Web](#web)).
  - `src/build-places.ts` rebuilds the weather's list of places, as `npm run places` (see [Places](#places)).
- `data/places.tsv`: the list of places that the weather finds a place in, built from GeoNames and committed (see [Places](#places)).
- `beni-voice.config.json`: the assistant's non-secret settings.
- `transcription/`: the local speech-to-text service, in Python.
- `wake-word/`: the recipe that trains the wake word model on the Mac, in Python (see [Wake word model](#wake-word-model)).
- `scripts/robot-daemon.sh`: starts and stops the oh-my-beni daemon in mock mode.
- `scripts/phonon.sh`: prepares, starts and stops Phonon's server, in Docker.
- `scripts/wake-word-model.sh`: sets up the recipe's environment with uv and runs it, as `npm run wake-word-model`.
- `scripts/selftest.sh`: the integration self-test against real local services.

## Conversation

The assistant runs in the terminal. Beni is a voice assistant: it answers free questions out loud, and its sources include the presenter's Twake Calendar, Mail and Chat, the weather and the web (see [Sources](#sources)).

- The presenter says "Hé Beni", or presses Enter, and speaks (see [Hands-free listening](#hands-free-listening)). The question ends when the presenter stops speaking, or at a second Enter.
- The recording stays in memory and goes to the transcription service.
- The language model answers the transcript. Each question reaches it with the weekday, the date, the time in the Mac's time zone and the default city, so that Beni can say which day or what time it is, and knows what "demain" means (see [Answers](#answers)). It reads the presenter's Twake Calendar, Mail or Chat, or the weather, the sources that are active, when the question is about them, and searches the web when asked to, or when the answer depends on recent or changing facts (see [Sources](#sources), [Twake services](#twake-services), [Weather](#weather) and [Web](#web)).
- Beni says the answer with the first voice that can, Phonon, then Gradium, then macOS `say`, in the session language, on the Mac speaker or through the robot (see [Voices](#voices) and [Robot output](#robot-output)).
- When the transcript is empty or unusable, Beni says it did not understand, without asking the model. When the model cannot answer, Beni apologizes.

### Prerequisites

- Node 22.18 or later, which runs the TypeScript sources directly.
- ffmpeg, which comes with ffplay: `brew install ffmpeg`. ffmpeg records the default input device, and ffplay plays Beni's voice from memory on the Mac.
- The macOS voices Thomas (French) and Samantha (English), for `say`.
- The transcription service, running (see below).
- Silero VAD's model file, which tells speech from silence so that the question can end when the presenter stops speaking. `npm run vad-model` fetches it to `models/`, which git ignores, from a pinned commit of github.com/snakers4/silero-vad (MIT), and keeps it only if its SHA-256 is the pinned one. The download needs no key. beni-voice checks the SHA-256 again at startup, and refuses to start without the right file, saying how to fetch it.
- The wake word model, `models/he_beni.onnx`, which each Mac trains with `npm run wake-word-model` (see [Wake word model](#wake-word-model)). It is optional: without it, beni-voice starts, says why on stderr, and listens for Enter alone, as it does when `handsFree` is off.
- Phonon's server, running, for Beni's first voice (see [Phonon server](#phonon-server)). Without it, Beni speaks with Gradium.
- The key to the language model's API, in the Keychain (see [API key](#api-key)).
- Gradium's key, in the Keychain. Without it, Gradium is off (see [Gradium key](#gradium-key)).
- No key for the weather: MET Norway serves it to any client that names itself in its User-Agent (see [Weather](#weather)).
- Staan's key, in the Keychain. Without it, the web is off (see [Staan key](#staan-key)).
- mcp-twake-ai, logged in to Twake with `mcp-twake-ai login` and connected to Twake Chat with `mcp-twake-ai login --chat --agent beni-voice`, which starts the MCP servers of Twake Calendar, Mail and Chat, those of the active sources (see [Sources](#sources) and [Twake services](#twake-services)).
- Microphone access for your terminal app. macOS asks for it on first use, and System Settings > Privacy & Security > Microphone changes it.

### Run

```sh
npm install
npm run vad-model
npm start
```

At startup, beni-voice reads the API keys, checks Phonon's server (see [Phonon](#phonon)), starts the MCP servers of the active sources (see [Sources](#sources)), then checks ffmpeg, the `say` voice of the session language, the transcription service, the language model and the microphone, plus ffplay on the Mac or the daemon for the robot. Whatever is missing is reported with how to fix it. It also warns of each active source whose server does not start, and of each allowed Twake tool that a server does not offer, and starts without them (see [Twake services](#twake-services)). Meanwhile, it renders the phrases that Beni says as it starts to read each source that started (see [While Beni reads](#while-beni-reads)), and, when the chat started, reads the chat mentions once, so that the first question about them finds them warm (see [Chat](#chat)). Once ready, it names the voices in the order Beni tries them. With `handsFree` on, it loads the wake word model right after Silero VAD's, and when the model is missing or cannot be loaded, it says why on stderr and goes on with Enter alone (see [Hands-free listening](#hands-free-listening)).

- Enter starts listening, as soon as the microphone is open. Silero VAD tells speech from silence on the recording's frames of 32 ms, and the question ends at the first of these (see `question.*` in [Configuration](#configuration)):
  - Silence: once the presenter has spoken, 0.8 s of silence ends the question, and Beni answers it. A shorter pause does not end it, and neither does the silence before the first word: that one is limited by the 5 s below.
  - Enter ends it at once, whatever the detector has heard.
  - The time limit: a question is cut once it has lasted 30 s, and answered as it is.
- When nobody speaks within 5 s of the start of listening, Beni goes back to idle, or to waiting for "Hé Beni" in hands-free listening, with no turn: nothing is transcribed, no timings show, and the next Enter starts listening again.
- The limits count the frames of the recording, not the clock, rounded up to whole frames of 32 ms, so that a recording handed over at once, as the end-to-end tests do, ends as one made in real time does. The clock only backs the time limit up: when the frames do not reach it in time, because the capture stopped or the detector hangs or cannot keep up, the question is cut 2 s after the limit, and Beni answers what was recorded, or reports the capture and says that it did not understand when the capture died. The timings count from the end of the question as detected: the recording time includes the silence that ended it, and the first audio counts from the moment that silence was long enough, not from the last word. The detector runs on the Mac, in memory: nothing of the audio goes to disk or is sent anywhere for it.
- The logs carry `question_ended` for each question, with `how` it ended, `silence`, `time-limit`, `no-speech` or `enter`, or, when hands-free listening stops under a question that is being asked in the open microphone, `muted` or `failed`, and `listeningMs`, the time from the start of listening to that end. They never carry the audio or what was said.
- When the detector cannot tell, the terminal shows "Problem with voice detection", with the reason, and the question ends only with Enter or at the time limit, which goes on counting the frames: the silence and the wait for speech are no longer judged.
- While the presenter speaks, beni-voice asks the transcription service to stay warm, so that a question asked after a pause is transcribed as fast as one asked right after another. The turn never waits for this request. A failure is logged as `keep_warm_failed`. A service without warm periods, as another OpenAI-compatible service may be, is logged as `keep_warm_unavailable`. It also asks the voices of the chain that have something to warm, Phonon only, to stay warm (see [Phonon](#phonon)); a failure is logged as `voice_keep_warm_failed`, with the voice. And it reads the chat mentions again (see [Chat](#chat)); a failure is logged as `brain_keep_warm_failed`.
- Each turn shows what Beni heard and said. It also shows how long recording, transcription, thinking (`thinking`: the calls to the language model, and the tools they ask for) and synthesis took, and the first audio: the time from the end of the question until the answer's first samples are handed to ffplay. When Beni said what it reads while the model read Twake, `acknowledgement` gives the time until that phrase's audio was handed to ffplay (see [While Beni reads](#while-beni-reads)).
- `model` lists how long each call to the language model took, in order, such as `model 0.62 s, 1.10 s`: the first call, then one after each round of tool calls. A call that fails counts, with its time until it failed, and it is the last, as Beni then apologizes. A turn without a call, as when Beni did not understand the question, shows no `model`. The thinking time includes them. The `turn` log event carries them as `modelMs`, in milliseconds, in one string such as `"620, 1100"`, or null without a call.
- When the language model called tools, `tools` lists them, in order, with their time, such as `tools twake-dav__get_todays_schedule 0.31 s`. A call marked `refused` ran nothing, and one marked `failed` made Beni apologize. The thinking time includes them.
- Synthesis lists each voice asked, in order, with its time from the request to its last piece of audio, or to its failure, such as `synthesis gradium failed 2.00 s, say 0.31 s`. The voice not marked `failed` spoke. One marked `cut` failed once Beni had begun to speak with it (see [Voices](#voices)).
- Once the question has ended, Enter stops the turn: Beni goes silent at once, whether it says the phrase it says while it reads Twake or the answer, and the requests to the language model and the voices are cancelled. A transcription or a tool call under way runs to its end, unheeded, and the turn does not wait for it. The terminal says "Stopped.", with no problem, no cut and no timings, and the logs carry `turn_stopped`, with the phase it was in. The next Enter starts listening. The history keeps the answer once Beni has begun to say it, and nothing of a turn stopped before. No tool call is sent after a stop, and ffplay failing to stop is logged as `speaker_stop_failed`.
- Ctrl-C stops any recording, the requests to the language model and the voice, and Beni's voice, where they are, and quits. A turn that it ends is a quit, not a failure: it shows no problem, no cut and no timings, asks no other voice, and is logged as `turn_quit`, with the phase it was in. The exit waits up to 1 s for that turn to end.
- In a terminal, beni-voice reads the keys one by one, so that a key can act without Enter: Enter and Ctrl-C do what they do above, M, with no Ctrl or Alt, mutes hands-free listening and turns it back on (see [Hands-free listening](#hands-free-listening)), Ctrl-D quits as Ctrl-C does, and any other key is ignored and not shown. That includes Ctrl-Z: raw mode has no suspend. When its input is not a terminal, as in the end-to-end tests, it reads lines: each is Enter, whatever it holds, an "m" included, and the end of the input quits, as Ctrl-D does in a terminal. A SIGINT or a SIGTERM quits in both cases. The terminal is given back as soon as the keys are no longer read, whether beni-voice quits or an error ends the reading, so before the servers close: a second Ctrl-C then ends an exit that hangs. A beni-voice killed with SIGKILL cannot give the terminal back: `reset` does.

ffplay adds time to each answer, part of it before the first sound, which the first audio does not include, so it starts with the request to the voice. On 2026-12-13, on the Mac's own audio output, ffplay ended 0.30 to 0.43 s past a 1 s WAV handed to it as it started, and 0.22 to 0.25 s past one handed to it 0.35 s after its start, roughly the time Gradium takes for its first 0.25 s of audio.

### Hands-free listening

With `handsFree` on, which is the default, and the wake word model in place (see [Wake word model](#wake-word-model)), beni-voice opens the Mac's microphone as it starts and keeps it open, so that the presenter can ask a question without a key: "Hé Beni", then the question. The terminal shows these phases, and on the robot the LEDs follow them (see [Robot output](#robot-output)):

- Waiting for the wake word: `Waiting for "Hé Beni". Press Enter to talk instead, M to mute, Ctrl-C to quit.` The robot's LEDs are a soft white.
- Listening, once Beni has heard "Hé Beni", or Enter has been pressed. The question is what the microphone records after the wake-up. The model hears the phrase as it ends, so a question said in the same breath, "Hé Beni, quel temps fait-il à Paris ?", keeps its first word, as the end-to-end tests check with the voices of `say`. The question ends as it does after Enter: 0.8 s of silence once the presenter has spoken, 5 s without a word, or the time limit of 30 s (see `question.*` in [Configuration](#configuration)). The LEDs are blue.
- The turn goes on as it does after Enter: transcribing, thinking and speaking. Beni then waits for "Hé Beni" again, in the microphone that stayed open, and does the same when nobody spoke or when Enter stopped the turn.
- Idle, once the presenter has muted hands-free listening: the microphone is closed, the terminal says `Hands-free listening is muted. Press M to turn it back on.` and shows the idle line, and the LEDs are off.

The keys:

- Enter keeps all its roles. While Beni waits, it starts listening at once, in the open microphone, and what came before the press is not in the question. While Beni listens, it ends the question, and once the question has ended, it stops Beni.
- M mutes hands-free listening, and turns it back on. Muted, Beni hears nothing of the room: the microphone is closed, and Enter asks a question as it does without hands-free listening, in a microphone that opens for that question and closes after it. Pressed again, M has Beni wait for "Hé Beni" again. A question that is being asked in the open microphone is dropped, unheard, when M mutes. A turn under way goes on to its end, and Beni is then idle. M is a key of the terminal: where the input is not a terminal, each line is Enter.
- Ctrl-C quits, and closes the microphone.

What is kept of the audio:

- Before the wake word, each frame goes to the wake word detector and nowhere else, which hears it in memory and forgets it. Nothing of it is kept, sent or written to disk, and it is never transcribed.
- The phrase is not part of the question. The detector wakes Beni as the phrase ends, and the question is made of the frames that come after the one that woke Beni.
- The question's audio stays in memory until it is transcribed, as it does after Enter, and goes to the transcription service on the Mac.
- The logs carry `wake_word` for each wake-up, with its time as every line has, and nothing else, and `hands_free`, with `state` `muted` or `on`, for each use of M. When M or a failure ends a question that was being asked in the open microphone, `question_ended` says so, with `how` `muted` or `failed`. The logs never carry audio or words.

The detector runs livekit-wakeword's model on the Mac's CPU, in beni-voice's own process: a score of 0.5 or more wakes Beni, and the next wake-up counts after 2 s. While Beni answers, the microphone's frames are dropped, and the phrase is not heard: Enter stops Beni, and interrupting it by voice is the work of [#93](https://github.com/mmaudet/beni-voice/issues/93).

Without the model, or with `handsFree` off, beni-voice starts as it did before hands-free listening: Beni is idle, M does nothing, and the microphone opens for a question only. When the model could not be loaded, beni-voice says why on stderr, with the command that trains it, and logs `hands_free_unavailable` as a warning. When the detector cannot tell, or the microphone that stays open stops by itself, as when it is unplugged, the terminal shows "Problem with wake word detection" or "Problem with recording", with the reason, and hands-free listening stops as if it were muted: Enter still works, and M tries again.

### Configuration

`beni-voice.config.json` holds the settings, and an environment variable overrides each one:

- `language`, or `BENI_LANGUAGE`: the session language, `fr` or `en`. It selects Beni's voices and spoken messages.
- `place`, or `BENI_PLACE`: the presenter's default city, Paris by default. Beni tells it to the model, with the date and the time, as the city where the presenter is unless said otherwise (see [Answers](#answers)). An empty name, in the file or in `BENI_PLACE`, is a config error.
- `transcription.url`, or `BENI_TRANSCRIPTION_URL`: the base URL of the transcription service.
- `llm.baseUrl`, or `BENI_LLM_BASE_URL`: the base URL of the language model's OpenAI-compatible API.
- `llm.model`, or `BENI_LLM_MODEL`: the model that answers.
- `voices.order`, or `BENI_VOICES`: the voices Beni tries for each answer, in order, among `phonon`, `gradium` and `say`. The default is `["phonon", "gradium", "say"]`, or `phonon,gradium,say` in the environment; `gradium,say` leaves Phonon out (see [Phonon](#phonon)).
  - `voices.phonon.url`, or `BENI_PHONON_URL`: the base URL of Phonon's server, `http://127.0.0.1:8880/v1` by default.
  - `voices.phonon.fr`, or `BENI_PHONON_VOICE_FR`: Phonon's voice in French sessions, Marius by default. Phonon speaks only French here.
  - `voices.gradium.url`, or `BENI_GRADIUM_URL`: the base URL of Gradium's API, `https://eu.api.gradium.ai/api` by default.
  - `voices.gradium.fr` and `voices.gradium.en`, or `BENI_GRADIUM_VOICE_FR` and `BENI_GRADIUM_VOICE_EN`: Gradium's voice id in each language.
  - `voices.say.fr` and `voices.say.en`, or `BENI_SAY_VOICE_FR` and `BENI_SAY_VOICE_EN`: the macOS voice in each language, Thomas and Samantha by default.
- `sources`, or `BENI_SOURCES`: the sources that Beni reads, among `calendar`, `mail`, `chat`, `weather` and `web` (see [Sources](#sources)). The default is all five, `["calendar", "mail", "chat", "weather", "web"]`, or `calendar,mail,chat,weather,web` in the environment; `BENI_SOURCES=calendar` leaves the mail, the chat, the weather and the web out. An unknown name is a config error that lists the valid ones, and so is a name given twice. An empty list, or an empty `BENI_SOURCES`, leaves every source out.
- `tools.maxRounds`, or `BENI_TOOL_ROUNDS`: how many rounds of tool calls a turn may take, from 1 to 5, 3 by default. After them, the model must answer.
- `tools.timeoutMs`, or `BENI_TOOL_TIMEOUT_MS`: how long one tool call may take, from 1000 to 30000 ms, 5000 by default. A search of the web gets 10000 ms, whatever this says (see [Web](#web)).
- `history.exchanges`, or `BENI_HISTORY_EXCHANGES`: how many of the session's last questions and answers Beni gives the model with each question, from 0 to 100, 10 by default. The oldest are dropped first, and 0 asks each question alone (see [Answers](#answers)).
- `question.silenceMs`, or `BENI_QUESTION_SILENCE_MS`: how long a silence after speech ends the question, from 100 to 5000 ms, 800 by default.
- `question.noSpeechMs`, or `BENI_QUESTION_NO_SPEECH_MS`: how long Beni listens for a first word before it goes back to idle, from 1000 to 30000 ms, 5000 by default. It may not exceed `question.limitMs`.
- `question.limitMs`, or `BENI_QUESTION_LIMIT_MS`: how long a question may last before Beni cuts it and answers it as it is, from 5000 to 120000 ms, 30000 by default.
- `handsFree`, or `BENI_HANDS_FREE`: `on`, the default, or `off`. On, Beni waits for "Hé Beni" as well as for Enter, once the wake word model is loaded (see [Hands-free listening](#hands-free-listening)). Off, beni-voice does not load the model, and the microphone opens only for a question asked with Enter. Any other value, in the file or in `BENI_HANDS_FREE`, is a config error. The end-to-end tests of the command turn it off, as they press Enter with a real microphone, where nobody says the phrase.
- `output`, or `BENI_OUTPUT`: where Beni speaks, `mac` (the default) or `robot`. The robot settings are only read for the robot:
  - `robot.daemonUrl`, or `BENI_DAEMON_URL`: the base URL of the oh-my-beni daemon, `http://127.0.0.1:8770` by default.
  - `robot.ttsPort`, or `BENI_TTS_PORT`: the port, on 127.0.0.1, where beni-voice serves the daemon's TTS requests, 8771 by default.
- `logLevel`, or `BENI_LOG_LEVEL`: `info`, `warn` or `error`. Logs go to stderr as JSON lines. They carry metadata only, such as phases, durations and statuses, never what was said.

```sh
BENI_LANGUAGE=en npm start
```

### Checks

```sh
npm run check
```

It runs the type check, ESLint, Prettier and the unit tests. The unit tests drive the conversation core through its ports, with fakes, a fake clock and a scripted chat model, and the transcription client, Phonon's and Gradium's adapters and the chat model's adapter against fake services. Of a long answer, Beni says only the whole sentences that fit, or the start of a first sentence that alone runs too long, on one line, and the turn log counts what it left out. At the turn, the first voice of the chain speaks, the next one says the same answer when one fails or throws, and the answer stays in the terminal when every voice fails. When the model starts to read Twake, Beni says the phrase of the source once, from the audio rendered at startup with the first voice that can, and the answer waits for its end, on the Mac and through the robot; a phrase that cannot play is only logged, and a quit while Beni says it ends the turn as a quit. Enter during the transcription, the thinking, a tool call, the phrase or the answer stops the turn at once, on the Mac and through the robot, whose speech the daemon is asked to cancel before the LEDs go off. The model gets at most the last `history.exchanges` exchanges of the session, the oldest dropped first and none with 0; a turn stopped once Beni has begun to say its answer counts as an exchange, and one stopped before does not. On the Mac, Beni starts to speak once 0.25 s of audio has come, and a voice that fails after that cuts Beni's voice. Phonon's and Gradium's adapters pass their audio on as it comes, and stop when the first samples or the next piece come late, when their request is cancelled, or when the session ends; so does the chat model's adapter when its request is cancelled. With a fake calendar, a fake mailbox and a fake chat whose catalogues hold write tools, only the allowed read-only tools are offered, a call to any other runs nothing, a failed call makes Beni apologize, and the rounds are bounded. The system message is pinned word for word, in French and in English, with every source active. Its first line, which tells the weekday, the date, the time and the default city, is pinned word for word too, in French and in English, for a scripted wall clock in several time zones, and it follows the clock from one question to the next, across midnight. With sources left out, the lines that speak of the active sources together name those only, and with none left it is the base alone, which tells the model to say that it cannot consult what none of its tools covers. With each source left out in turn, its lines are not in it and none of its tools is offered. With the weather, the web or both alone, the lines that speak of what Beni cannot do yet are not in it. The waiting phrases are rendered for the active sources only, and no warm-up of the chat's mentions runs when the chat is left out. The brain refuses a second search of the web for a question, with an error that has the model answer from what the first gave or say that it found no result, whether the two come in one reply of the model or in two rounds; it counts the calls that ran, a search that failed included, so that a refused call does not use the search up, and the next question searches again, and the other sources may be called as often as the rounds allow. A source whose server did not start is left out in the same way: the others keep their tools and their lines, Beni says that it cannot consult the one that is missing, and with none started it answers from what it knows, with no phrase to render and no warm-up to run. The comparison of the allowed tools with a server's tools names those that the server does not list and those that it lists without saying that it only reads, and nothing else. The warnings of the startup are read as the presenter reads them: for each source whose server did not start, a line and a log event that give why on one line, even when the server said it on several, and the command that logs in, the chat's own for the chat, and none for the weather and the web, which log in to nothing, or, for a source whose key could not be read, why and the command that adds it; then those of the tools, for the sources that started only. The MCP adapter runs against a fake server over stdio, and so do the servers of the sources, with one that starts, one that fails as it starts and a command that is not installed: the first is kept, and the others are given with why. A source that needs a key gets it from the Keychain, through a fake, in its server's environment, with the limit of its calls and the language of the session, and never in its arguments, and one whose key cannot be read is left out without its server starting, while the others start. A source that needs none, the weather, starts without the Keychain being read, and its server still gets the limit of its calls and the language of the session. The limit of a call is the one that its source declares, 10 s for the web, or `tools.timeoutMs` for a source that declares none: it holds the wait for each call of the source's tools, and a server of beni-voice's own is told it, to answer before then. The own scripts of the weather and the web are started with Node, and list their tool as only reading. The Keychain items of the keys, that of the web among them, and the command that adds one are pinned. The code that serves read-only tools over stdio, which the MCP servers of beni-voice's own share, runs through the MCP adapter against a fake server: it lists its tools as only reading, runs a tool with its arguments, hands the model the error that a tool reports, reports a tool that throws and goes on serving, refuses a tool that it does not list, and tells a tool when the client gives up on its call. The weather server runs the same way, against a fake HTTP server that stands in for MET Norway, with a clock that does not pass and a folder of its own for the forecasts: it lists `get_weather` as only reading, with a place, a country and a number of days and no language, and starts without a key, but not without the language of the session; it finds the place by its name in the committed list, written in French or English, in capitals or without accents, or with its country, takes among the places that share a name the one in the country that it is given, in any case, else the one that has the name as its own and not as an alternate, else the most populous, and names the country in the language of the session, whatever language the model says it speaks; it asks for the complete forecast of Locationforecast 2.0, with the coordinates to at most four decimals, the altitude of the place, below sea level too, and none for a place that GeoNames gives none, and a User-Agent that names beni-voice and its page and no person; it gives the model the current conditions and the days of the forecast, cut where the place's days are and not at midnight UTC, with a null for a value that MET Norway leaves out; it keeps each forecast on disk, gives it again without asking, to the next session too, for three hours at the least and until it expires when that is later, then asks again with its Last-Modified as If-Modified-Since, and keeps the forecast when MET Norway has no change or takes the new one when it has; it tells the model that no place has the name, or that MET Norway answers with an error status, with something that holds no forecast or too late, or is not there, without keeping what it refused, and refuses a missing or blank place, a country that is not two letters and a number of days that is not a whole number from 1 to 7 without asking MET Norway anything; and it gives up on MET Norway before the limit of the call. Its settings are read from the environment in a function of their own, whose tests pin MET Norway's host, beni-voice's folder of the user's cache and the clock as the defaults, and the committed list of places as the list. The forecasts are tested on their own too, from the steps that MET Norway gives: the day is cut at the local midnight of the place, also in a zone that is not a whole number of hours from UTC, the first day holds only the hours from now on, the rain of the hours and of the six-hour periods past them is counted once, each in the day that its middle falls in, and the sky is that of the twelve hours after six in the morning. So is the list of places, which is built from lines of GeoNames' file with the names that a place goes by without accents but with their apostrophes, its own name and its ASCII name apart from its other names, in the Latin script only, its altitude below sea level kept, a name that is not a name left out and a line that does not look like a place refused; the committed list is looked up for "Lyon", "Londres" and "London", for a name that two countries share, with and without the country, for "Venice", "Venise", "Zaragoza" and "Stavropol", which each find their own place and not a larger one that has the name as an alternate name, for "Pékin", "Mexico" and "Calcutta", which find Beijing, Mexico City and Kolkata with their country and a smaller place that has the name as its own without it, and for a name that none has. The web server runs the same way, against a fake HTTP server that stands in for Staan: it lists `search_web` as only reading, with a query as its only argument, and does not start without its key or without the language of the session; it asks for the excerpts of the pages, and not only for the results of the search, in the market of the session, `fr-fr` for French and `en-us` for English, whatever language the model says it speaks; it gives the model the title, the site, the date and the excerpts of each of the first five results that Staan gives, the most relevant first, the preview of the search for a page that Staan picked no excerpt of, a null for a site or a date that Staan leaves out, and an empty list when the web has nothing for the query; it tells the model that Staan gave nothing to read, that it answered with an error status, whichever it is and without what it said with it, that it answered with something other than JSON, or that it is not there, and refuses a missing or blank query, and one of more than 400 characters, without asking Staan anything; it gives up on Staan before the limit of its call, and waits for a slow Staan as long as that limit allows; and it sends its key as a bearer token, never in the address, and says nothing of it on its answers or on its stderr, even when Staan echoes it in an error or cannot be reached. Its settings are read from the environment in a function of their own, whose tests pin Staan's address as the default, and the market of each language of the session. What the servers of beni-voice read there, the language of the session, how the limit of a call gives the deadline of its requests and, for a service that takes one, the key, is read by functions that they share, with tests of their own. The config tests cover the `sources` setting, its override, an empty list and the rejection of an unknown name or a name given twice, and the `place` setting, its override and the rejection of an empty name. The line that says what the startup checks names only the services of the active sources. The key reader runs against a fake terminal: it reports Enter, whether the terminal sends a carriage return or a line feed, ignores the other keys, Ctrl-Z among them, and ends at Ctrl-C, at Ctrl-D, at the end of the input or when its signal aborts, reporting nothing after that and giving the terminal back each time, also when the handler of a key throws; an input that is not a terminal is read by lines, where Ctrl-C is only a character. The conversation core is given a scripted voice detector, and ends a question after 0.8 s of silence that follows speech, at Enter or at the time limit, or, when nobody speaks, with no turn at all, and logs how, without audio or text. The time limit still cuts a question once the detector has failed, and a fake clock cuts one whose frames stop coming, 2 s after its limit. The detector's adapter runs Silero VAD on speech that `say` makes, with silences added in memory, alone and under the question's listening, which ends a question after silence, gives it up when nobody speaks and cuts it at the limit, so these tests need the model file (see the prerequisites above) and `say`. The adapter that fetches the model keeps it only if its SHA-256 is the pinned one. The conversation core is given a scripted wake word detector, and a recorder that stays open. Beni waits for the wake word, whose frames go to the detector alone, and listens to what comes after the frame that woke it, never to the phrase or what came before; the question ends as it does after Enter, and Beni then waits again, as it does when nobody spoke or when the turn was stopped. Enter starts listening at once while Beni waits. M closes the microphone, drops a question that is being asked in it, turns the robot's LEDs off and lets a turn under way end, and turns hands-free listening back on. A detector that cannot tell, one that falls ten seconds behind the microphone and a microphone that stops by itself stop hands-free listening with a problem shown, even when the display fails, and M tries again. A quit closes the microphone, whether Beni waits, listens or is still opening it. The logs carry the wake-up and each use of M, never the audio. The terminal shows the waiting phase and the muted notice, and the key reader reports M, but not with Ctrl or Alt. The recorder's adapter tells a capture that stops by itself, never one that a stop or a discard ended, and logs what the listener that it tells throws. The robot's soft white is pinned as the pixels that the daemon gets. The adapter of the wake word detector runs the trained model on phrases that `say` makes: it hears "Hé Beni" and "Hey Beni" in the voice Thomas, and "Hey, Beni" in the voice Samantha, once, as the phrase ends, within 0.3 s before the end of its audio and 0.1 s after, also when a question follows it in the same breath, hears nothing in names that sound like Beni, in French and English sentences or in silence, starts each detection from a clean memory, and refuses the frames of a detection that another has replaced, so these tests need the model and the voices Thomas and Samantha, and are skipped, with a notice, without them. The config tests cover the `handsFree` setting, its override and the rejection of any value but "on" and "off". The end-to-end tests' search for whole words in the logs has unit tests too.

The end-to-end tests use the microphone, and the language model's and Gradium's APIs with their keys in the Keychain. They start their own transcription service from the checkout, on a free port, so that they always measure the current code; set `BENI_TRANSCRIPTION_URL` to run them against a service that is already running instead. They need Silero VAD's model file too, which the command loads at startup (see the prerequisites above). The tests of hands-free listening need the trained wake word model as well, and are skipped, with a notice, without it. They read Twake only, whatever the config file and `BENI_SOURCES` say, so that they neither ask MET Norway for the weather nor need Staan's key for the web, which have tests of their own: those of the weather need no key but the language model's, and those of the web are skipped, with a notice, without Staan's. They also start their own Phonon server with `scripts/phonon.sh`, on a free port and without your extra voices, so they need Docker running and Phonon's setup done (see [Phonon server](#phonon-server)); without them, the run fails and says so. Its container is named after the run, and the next run removes it if the run ended before stopping it, as on Ctrl-C. Set `BENI_PHONON_URL` to run them against a server that is already running instead:

```sh
npm run e2e
```

- Two French questions, one as short as "Qui es-tu ?", and an English one, spoken by `say` in place of the microphone, go through the real transcription service, `say` and ffplay, with a brain that says them back. Beni must say back the key words, without the French primer, and the logs must not contain them. A second of silence in a French session must be heard as nothing, and Beni must say that it did not understand.
- A French and an English question, spoken by `say` and followed by silence, go through Silero VAD, the real transcription service, `say` and ffplay, with a brain that says them back, after one press of the talk key only: the silence must end each question, and Beni must say back the key words, without the French primer. The logs must say that the question ended in silence, and must not contain the key words.
- "Hé Beni" in a French session and "Hey, Beni" in an English one, each followed by a question and by silence, said by `say` after a sentence meant for someone else, go through a microphone that stays open, the real wake word model, Silero VAD, the real transcription service, `say` and ffplay, with a brain that says the question back, and no key is pressed. The question comes after a pause, or in the same breath as the phrase, as one sentence, which makes four cases. Beni must wake once, listen to what follows, say back the key words, in the same breath the question's first word among them, and wait for "Hé Beni" again in the same microphone, which the quit closes. Neither the sentence meant for someone else nor the phrase may be in what Beni heard, however the transcription spells Beni's name, in the logs or in the audio that the transcription service got, which holds no more than what came after the phrase, with its silences. The logs carry the wake-up, with its time, and nothing that was said, and nothing is left on disk. These tests are skipped, with a notice, when the model is not trained or the voices that the config names for `say`, Thomas and Samantha by default, are not installed.
- The language model must answer "Qui es-tu ?" as Beni, with "vous", "Who are you?" as Beni, and a multiplication with the result in words. What Beni says of each answer, here and in the tests of the Twake services, must hold at most three sentences and 200 characters, on one line, without markdown or links; a failure names the problem, never the answer. These questions go to the brain as text, so that they test the model and what Beni says of its answers, without the transcription. As Beni leaves out what does not fit, a model that writes too much no longer fails them.
- Asked "Quel jour sommes-nous ?" in a French session and "What day is it?" in an English one, the language model must name today's weekday, as the Mac's calendar says it, and asked "Quel jour serons-nous demain ?" in a French session, tomorrow's. It has no clock: it reads the day in the first line of its system message, which the real clock gives, and takes "demain" for the day after it. Like the answers above, what Beni says must hold at most three sentences and 200 characters, on one line, without markdown or links.
- With the mail turned off, the model is offered the tools of the calendar and the chat only, which read nothing, and asked "Est-ce que j'ai des mails importants non lus ?": it must answer that Beni cannot consult the mail, and call no tool.
- A French session spoken by `say` goes through the real transcription service and language model: the second question needs the first one's answer. Each answer is timed, and the logs carry neither what was said nor the key.
- The live MCP servers of Twake Calendar, Mail and Chat, started by mcp-twake-ai, list each allowed tool as read-only. The newest unread mail stays unread once read with its thread, and the unread chat rooms stay unread once their messages and the mentions are read. With these servers and the real language model, which is offered the tools of all three and told the inbox's id, as in beni-voice, "Qu'est-ce que j'ai à l'agenda aujourd'hui ?" is answered after reading today's schedule, and "Et demain ?" after reading tomorrow's. "Est-ce que j'ai des mails importants non lus ?" is answered by naming a sender of the newest unread mail in the inbox, which stays unread, and "Qui m'a mentionné dans le chat ?" by naming who wrote one of the latest mentions and in which room, which leaves the rooms unread. "Est-ce que j'ai des messages non lus dans le chat ?" is answered after reading the chat, by naming who wrote one of the unread messages or in which room, which leaves the rooms unread. Asked to add a meeting, to reply to, send or forward a mail, or to write or send a message in the chat, Beni says it cannot yet and runs no tool that writes. Beni's tool calls wait `tools.timeoutMs`, as in beni-voice, while the tests read the services through servers of their own, which wait 15 s. A read of theirs that fails, or comes back as an error, is made once more, as a fresh server sometimes answers its first call with an error: that stopped 2 runs of 10 on 2026-12-16, before Beni was asked. The tests find the inbox's id as beni-voice does: when beni-voice would find none, the test of the mail fails first, with the line that it would write, and the others do not depend on it. These tests only read the calendar, the mail and the chat, and no failure prints what they hold.
- With the weather server of beni-voice's own, the real MET Norway and the real language model, which is offered the weather's tool alone, "Quel temps fait-il ?" is answered after Beni says "Je regarde la météo.", from a call for the default city, and "Quel temps fera-t-il demain à Lyon ?" from a call for Lyon, or for Marseille when Lyon is the default city, over two days at least. The model gives the country of the place in each of these calls, as the system message asks. The first call of each returns the place that was found, with its country, the current conditions and the days with their sky and their temperatures, and not an error. Each answer holds at most three sentences and 200 characters, on one line, without markdown or links. These questions go to the conversation as text, so that they test the model and the weather, not the transcription. They need no key but the language model's, so they are not skipped. They are the only tests that ask the real MET Norway, and only when the forecast of a place is not on disk yet, in `~/.cache/beni-voice/met-norway`, where the server keeps it for three hours at the least: delete the folder to have them ask again (see [Weather](#weather)).
- With the web server of beni-voice's own, Staan's API and the real language model, which is offered the web's tool alone, "Quelle est l’actualité du jour en France ?" is answered after Beni says "Je cherche sur le web.", from a search whose first answer is a list of results in the French market, the first with a title and its excerpts, and not an error. The answer holds at most three sentences and 200 characters, on one line, without markdown or links. The question goes to the conversation as text, so that it tests the model and the web, not the transcription. Without Staan's key in the Keychain (see [Staan key](#staan-key)), the test is skipped, and a notice on stderr gives the command that adds it. It is the only test that asks the real Staan, and it passed with the presenter's key on 2026-12-17: Beni said "Je cherche sur le web." and answered from one search, in 8.5 s (see [Web](#web)).
- The real `beni-voice` command starts, records 1.5 s from the microphone, answers, and quits cleanly on Ctrl-C, leaving no ffmpeg process and no temporary folder. Its logs must say how the question ended, and must not carry what it heard or said, looked for as whole words: a noise heard as a short word such as "se" is not found inside "phase". They must not carry `tool_unavailable`, `source_unavailable` or `inbox_not_found` either, as the live servers start, list every allowed tool as read-only, and Twake Mail lists its inbox.
- ffplay stops where it is when told to, and once the session ends, as on Ctrl-C, whether it plays, waits for its first samples or waits for the rest of the audio.
- When its microphone capture dies during a question, the command reports it and Beni says it did not understand.
- Without ffmpeg, or without a reachable transcription service, the command refuses to start and says how to fix it. So it does without the API key, naming the Keychain item to create, and with a model the API does not serve, listing those it serves.
- With the folders that hold `mcp-twake-ai` left out of the command's PATH, so that each Twake server is not installed, as on a machine without Twake, the command starts all the same: it writes a line to stderr for each Twake source, with why and the command that logs in, logs `source_unavailable` for each, renders no waiting phrase for them, says that Beni is ready and quits cleanly on Ctrl-C. Nothing on the machine moves, and no Twake account is read. ffmpeg and ffplay must not live in one of these folders, or the command would not find them either. With the transcription service unreachable as well, the command refuses to start and shows only that problem.
- After 15 s of idle each time, three French questions of 2 to 5 s go through the conversation core and the real transcription client. Each must be transcribed in under 0.3 s from the end of its recording.
- Gradium says a French and an English sentence, which the real transcription service hears back. Beni starts to say three sentences with Gradium within 1 s of the question, and from there each piece of the audio comes before the speaker has played the ones before it. The command speaks with Gradium first and shows no key. Without Gradium's key, it warns and speaks with `say`. When Gradium refuses, `say` speaks the answer and the terminal shows why. No ffplay outlives a turn of these tests, not even the one started for Gradium when it refuses. With Gradium as its only voice and no key, it does not start. The other tests of the command speak with `say` only, as Gradium charges by the character.
- Phonon's server, started for the tests, answers with French among its languages. Phonon says a French sentence with the voice of the config file, which the real transcription service hears back. Once warm, Beni starts to say three sentences with Phonon within 0.5 s of the question, and the audio stays ahead of the speaker to the end. The command speaks with Phonon first. Without a server, it says that Phonon is off and how to start it, and speaks with `say`; with Phonon as its only voice, it does not start. In an English session, it says that Phonon is off and speaks with `say`. Quit with Ctrl-C as Beni starts to speak, it shows no problem, no cut and no timings, and logs the quit. Stopped with Enter as Beni speaks, it says "Stopped.", with no problem, no cut and no timings, leaves no ffplay, and listens at the next Enter. Asked about the agenda, through a fake transcription service as nobody speaks into the microphone, the command says with Phonon that it reads the agenda, then answers, and the timings show the phrase before the first audio; no failure prints what the agenda holds.
- `scripts/robot-daemon.sh` starts the mock daemon on free ports, in a temporary folder. A French question then goes through the robot output, with recording proxies between beni-voice and the daemon, and between the daemon and beni-voice's TTS endpoint:
  - beni-voice calls exactly the daemon routes of a turn, in order, and the speech sway goes from on to off;
  - the daemon fetches the answer's audio from beni-voice in its TTS contract format, and its log does not contain the question's key words;
  - with a brain that reads the calendar, the robot says the phrase rendered at startup, then the answer, both fetched from beni-voice, with the LEDs amber between them;
  - stopped as the robot speaks, beni-voice asks the daemon to cancel the speech, without a body, then turns the LEDs off;
  - the daemon plays Gradium's audio, whose WAV header leaves the sizes open;
  - once the mock robot is paused, the daemon refuses to speak, the terminal says so, and no audio is fetched. beni-voice sends no LED request, so the LEDs stay on the daemon's `alert_red` preset. Once the robot is resumed, the LEDs turn off within two seconds, as Beni is idle, without another turn, and the next turn shows its phases on the LEDs again.
- The command turns the robot's LEDs off at startup and on exit, unless the robot is paused, and serves the audio on 127.0.0.1 only. It refuses to start without a reachable daemon, and says how to start it. On the Mac, it never contacts a daemon whose URL is set.

They take about three minutes, and the robot tests need the daemon built (see [Robot output](#robot-output)). ffplay plays to a silent audio driver during these tests, so nothing is heard. A missing microphone permission is not covered, as a test cannot revoke it, and neither is a real terminal: the tests drive beni-voice through a pipe, where Enter is a line and Ctrl-C a SIGINT sent to the process.

GitHub Actions runs `npm run check` on each pull request to main and each push to main, on a macOS runner with Node 22 and no secret (`.github/workflows/ci.yml`): it installs the dependencies with `npm ci`, fetches Silero VAD's model with `npm run vad-model`, then runs the check, so that each pull request shows its result. The runner is a Mac because the unit tests use `say` and the Keychain's `security` command. Where Thomas or Samantha is not installed, the unit tests that need speech from `say` are skipped, and the output says which voices are missing. The end-to-end tests and the [self-test](#self-test) stay local: they need the microphone, the keys in the Keychain, Docker, the transcription service and the Twake account, which a runner does not have. The Python checks of `transcription/` and `wake-word/` stay local too (see [Transcription service](#transcription-service) and [Wake word model](#wake-word-model)).

## Answers

Beni's answers come from Qwen, which Scaleway serves through LINAGORA's OpenAI-compatible API.

- The API is at `https://ai-api.linagora.com/v1`, and the model is `qwen3.8-scaleway`, both confirmed by listing the models with the key. `ai.linagora.com` itself is a web app, which refuses the key.
- The API lists no separate instruct variant of Qwen, and `qwen3.8-scaleway` reasons before it answers unless told otherwise. beni-voice asks for `reasoning_effort: "low"` on the first call for each question, and `"none"` on the calls that follow tool results.
  - Turning the reasoning off brought a short answer from about 0.8 s down to 0.2 to 0.6 s, but then the model often answered a question about Twake without reading Twake, and made the data up.
  - With the low effort on the first call, it read Twake in each of 6 runs of each question about it. In runs alternating with the reasoning off, an answer about the agenda or the mail took 0.3 to 0.9 s more in a first series, an answer about the agenda 0.1 to 0.3 s more in a second one, and "Et demain ?" after it 0 to 0.2 s more.
- The system prompt makes Beni answer in the session language, in one to three short spoken sentences, without lists, markdown, links or emojis, with numbers, times and dates in words. In French, Beni says "vous". Its system message tells the model about the sources that are active, and only those (see [Sources](#sources) and [Twake services](#twake-services)).
- The system message starts with a line that gives the model what it cannot know without a clock: the weekday and the date, the time in the Mac's time zone, and the default city (`place`), in the session language, such as « Nous sommes le mardi 15 décembre 2026 et il est 14:05 ; la ville par défaut de la personne est Paris. », or in English "Today is Tuesday, December 15, 2026, and the time is 14:05; the person's default city is Paris." Beni reads the clock again at each question, so the line follows the day and the hour, and "Quel jour sommes-nous ?", "Quelle heure est-il ?" and "demain" are answered from it. The time is on 24 hours in both languages. The persona comes under this line, and it presents Beni as a voice assistant, not as the assistant of one service: what Beni can consult is what the lines of the active sources say.
- Beni says at most three sentences and 200 characters of an answer, about 10 s of speech with Phonon's Marius, who says about 20 characters a second. When the model writes more, Beni says its whole sentences, in order, while they fit. When even the first sentence runs over 200 characters, Beni says its start, up to its last comma or semicolon between the 100th and the 200th character, closed by a period, or else up to its last word within the limit, closed by "…": a question never gets silence for an answer, and Beni never says more than 200 characters. Beni says its answer on one line, whatever line breaks the model wrote. A last sentence left without its final punctuation, as the model's token cap leaves it, is never said, unless it is the only one. A sentence ends at ".", "!", "?" or "…" followed by a space and a capital letter or a digit, maybe after an opening quote, but not at the period of a title such as "Mme" or "Dr", nor after an initial such as the "M." of "M. Dupont". A closing quote may follow the final punctuation, French spaced ones included. The terminal shows what Beni said, and the next question is asked in the light of it.
- The calls without reasoning, which are those after the tools, may write 120 tokens at most, about twice what Beni says: an answer that runs away stops early. The first call, which reasons, may write 2000, as its reasoning counts against that cap.
- The `turn` log event gives the length of what Beni said, `answerCharacters` and `answerSentences`, and what it left out of the model's answer, `leftOutCharacters` and `leftOutSentences`, null when nothing was left out. These are numbers only, never words.
- The conversation keeps the session's last questions and answers in memory, as many as `history.exchanges` says, 10 by default, and gives them to the brain, so a follow-up question is answered in context. The oldest are dropped first, so that a long session, such as a day at a stand, does not slow the model down, and a visitor's questions reach the next visitor's answers only while they are among the last ones; with 0, each question is asked alone. A question that gets no answer stays out of them, and so does what the tools read: for a follow-up such as "Et demain ?", the model reads Twake again. They are gone when beni-voice exits.
- After 8 s without an answer, or on an error, Beni says a short apology and the terminal shows why. A failed request is not retried.

### API key

beni-voice reads the key at startup from the Keychain item of service `beni-voice` and account `ai.linagora.com`, and keeps it in memory only. Without it, beni-voice refuses to start, and gives the command that creates the item, or replaces its key:

```sh
security add-generic-password -U -s beni-voice -a ai.linagora.com -w
```

The command prompts for the key, which so stays out of the shell history.

- At startup, beni-voice lists the API's models, which checks the key and the model: it does not start when the API does not answer, refuses the key or does not list the model.
- The proxy behind the API puts the end of a refused key in its error messages, and the key's alias when the key is over budget; beni-voice hides both.
- No key holds a control character, such as a line break. One pasted on two lines would break the header that carries it, and the header's error quotes the whole key. So beni-voice refuses such a key when it reads it, Gradium's key too, says to add it again, and shows no part of it. The line break that ends what the Keychain gives is not part of the key.
- beni-voice ignores the shell's `OPENAI_*` variables, which are meant for other tools. Of the headers the OpenAI client would send, it keeps only `Authorization`, `Content-Type` and `Accept`.

## Sources

Beni reads its sources, and nothing else. A source is something that the model reads through the tools of an MCP server. There are five: the presenter's Twake services, `calendar`, `mail` and `chat`, then `weather` and `web`.

- Each source is declared once, in `src/conversation/sources.ts`: how its server starts, as plain data of one of two kinds (Twake's launcher, with the command, its arguments and the arguments of the command that logs in, which the hint of a failed start shows; or a script of beni-voice's own in `src/servers/`, which only names its file), its display name, the name of its tool server, the tools that Beni may call on it, how long a call of them may take when that is not `tools.timeoutMs`, how many calls of them one question may make, when that is fewer than the rounds allow, the phrase that Beni says as it starts to read it, in French and in English, and what the system message says of it. `src/adapters/source-servers.ts` starts the servers as the declarations say, with mcp-twake-ai for the three Twake sources (see [Twake services](#twake-services)) and with Node for the weather and the web (see [Weather](#weather) and [Web](#web)), so that adding a source is one declaration and the code of its server. The conversation core knows no path and no process: the adapter finds the script of an own server. The tools that a source allows stay in the code, as they are what guarantees that Beni only reads.
- `sources`, or `BENI_SOURCES`, lists the active sources, all five by default (see [Configuration](#configuration)). In front of an audience, `BENI_SOURCES=calendar npm start` keeps the agenda and leaves the mail, the chat, the weather and the web out.
- A source that is not active is left out everywhere. beni-voice does not start its server, so it needs neither its login nor its key, nor its service. The line that says what the startup checks does not name its service. The model is offered none of its tools, and the system message holds none of its lines. Beni renders no waiting phrase for it, and with the chat left out, nothing keeps its mentions warm.
- The system message is a line that tells the date, the time and the default city (see [Answers](#answers)), then a base with what the active sources add in the middle, in the order calendar, mail, chat, weather, web. The base says first that Beni is a voice assistant and how it speaks, and last that Beni says so when it does not know, and that it cannot consult what none of its tools covers. Each source declares its own lines, how to read it and how to answer about it (see [Agenda](#agenda), [Mail](#mail), [Chat](#chat), [Weather](#weather) and [Web](#web)), and the pieces of three lines that speak of the active sources together: what their tools let the model read, how to give the next items, which is one line once any source is active, and what Beni cannot do yet, which is left out when no active source has something to say. A line may be a function of what the startup found of the sources: the mail's is of the id of its inbox (see [Mail](#mail)). With the mail left out, the model hears nothing of the mail, and is told what to say when asked about it; an end-to-end test asks the real model about the unread mail then (see [Checks](#checks)).
- An unknown name is a config error that lists the valid ones, and so is a name given twice. An empty list is allowed: Beni then reads nothing and answers from what it knows.
- An active source whose server does not start, or whose key cannot be read, is left out as one that is not active is, and the startup warns of it (see [Twake services](#twake-services), [Weather](#weather) and [Web](#web)). The model is offered none of its tools, and the system message holds none of its lines, so Beni says that it cannot consult it. Beni renders no waiting phrase for it, and when the chat's server does not start, nothing keeps its mentions warm. With no server started, Beni starts all the same and answers from what it knows.

## Twake services

Beni reads the presenter's Twake Calendar, Mail and Chat, its three sources (see [Sources](#sources)), and never changes them.

- At startup, beni-voice starts the MCP server of each service whose source is active over stdio with mcp-twake-ai: twake-dav for the calendar with `mcp-twake-ai run dav --agent beni-voice`, twake-mail for the mail with `mcp-twake-ai run mail --agent beni-voice`, and twake-chat for the chat with `mcp-twake-ai run chat --agent beni-voice`. The launcher signs in to Twake with its own sessions, so beni-voice holds no Twake credential. The chat's session is beni-voice's own Matrix device, which `mcp-twake-ai login --chat --agent beni-voice` opens; when it is missing, beni-voice names that command. A server reaches its service as it starts, so a start that fails is tried once more. When a server still does not start, beni-voice starts without its source, and shows the end of what the server said. It closes the servers on exit, but the agent's shared chat server, which the chat's server reaches, stops only after ten idle minutes.
- When a server does not start, beni-voice leaves its source out (see [Sources](#sources)) and starts with the others, or with none. It writes one line to stderr, before "Beni is ready", that names the service, the command that did not start its server, why, and how to fix it, such as `Twake Chat is off, as its MCP server did not start with mcp-twake-ai run chat --agent beni-voice: mcp-twake-ai is not installed. beni-voice reads Twake through mcp-twake-ai: check that it is installed, and log in to Twake with: mcp-twake-ai login --chat --agent beni-voice`. The reason is how the start failed, with the end of what the server said, on one line, or that mcp-twake-ai is not installed. beni-voice also logs it as `source_unavailable`, a warning, with the `source`, `calendar`, `mail`, `chat`, `weather` or `web`, and the `reason`, as the server gave it. The servers of the weather and the web sign in to nothing, so their lines have no hint about logging in to Twake. As with the warnings about tools, they come once the other checks have passed, so a startup that fails shows only its problems. The checks of the model, the transcription service, the voices, the microphone and the robot still stop the startup.
- The model is offered only the tools that beni-voice allows and that their server marks as read-only. Their names carry the server's, such as `twake-dav__get_todays_schedule`.
- At startup, beni-voice compares the tools that it allows on each server that started with the tools that the server lists. For each allowed tool that the server does not list, or lists without saying that it only reads, it writes a line to stderr before "Beni is ready", such as `Twake Chat's server does not list get_mentions, so Beni will not use it.` or `Twake Chat's server lists get_mentions without saying that it only reads, so Beni will not use it.`, and logs it as `tool_unavailable`, a warning, with the `server`, the `tool` and the `reason`, `missing` or `may write`. Beni starts anyway, and the model is offered the other tools. The warning comes once the other checks have passed, so a startup that fails shows only its problems.
- Once the mail's server has started, beni-voice also looks up the inbox's id with its `list_mailboxes`, to give it to the model, and warns when it cannot find it (see [Mail](#mail)).
- A call to any other tool, or with arguments that are not a JSON object, is refused in code: nothing runs, and the model is told why. beni-voice also declares no MCP client capability: twake-dav asks the client to approve a write, and refuses it when the client cannot be asked, unless its approval is configured otherwise.
- A turn may take `tools.maxRounds` rounds of tool calls, after which the model must answer. A call that takes longer than `tools.timeoutMs`, or than the limit of its source when that has one, such as the 10 s of the web (see [Web](#web)), or that loses the server, makes Beni apologize. A source may allow only so many calls of its tools for one question, such as the one search of the web (see [Web](#web)): a call beyond it runs nothing, and the error that the model reads has it answer from what the first calls gave, or say that it found no result. An error that a tool reports, such as a date it cannot read, goes back to the model, which can call it again, within what its source allows.
- The logs name the tools called and their total time, never what they read. The servers' own logs, on their stderr, are read only while they start, to explain a failed start.

### While Beni reads

As soon as the model calls its first allowed tool, Beni says a short phrase that names the source it reads, so that a question about Twake, the weather or the web does not wait in silence: "Je regarde votre agenda.", "Je regarde vos mails.", "Je regarde le chat.", "Je regarde la météo." or "Je cherche sur le web.", and in English "Let me check your calendar.", "Let me check your mail.", "Let me check the chat.", "Let me check the weather." or "Let me search the web.".

- Beni says it once a turn, for the source of the first call that runs, never for a call that is refused. An answer without tools gets none.
- At startup, while it checks the rest, beni-voice renders the session language's phrases of the active sources, five with every source active, one after the other, each with the first voice of the chain that can, and keeps their audio in memory, so that a phrase plays at once. A source that is left out has none rendered. The logs name the voice that rendered each phrase, as `acknowledgements_ready`. A phrase that no voice could render is null there, and logged as `acknowledgement_unrendered`, with its `source` and why; Beni never says it.
- The answer waits for the end of the phrase, then follows. The terminal shows the phrase on its own `Beni:` line, the history does not keep it, and it counts in neither of the answer's limits.
- The timings line shows `acknowledgement`, the time from the end of the question until the phrase's audio is handed to ffplay or to the robot's daemon, and the `turn` log event carries it as `acknowledgementMs`. The first audio stays the answer's.
- Once said, the phrase is logged as `acknowledgement`, with its `source`. A phrase that cannot play is logged as `acknowledgement_failed`, with the reason, and the turn goes on, with no problem shown for it. Ctrl-C while Beni says it quits as at any other time.

### Agenda

- The calendar tools are `get_todays_schedule`, `get_events_in_range`, `get_next_event`, `search_events` and `list_calendars`.
- They read dates in English, so the system prompt has the model pass periods such as `tomorrow`, and read the calendar again for a follow-up such as "Et demain ?".
- Beni says in one sentence how many events the day holds and the next one with its time, then the others by name only if they fit (see [Answers](#answers)).
- Asked to create, change or delete an event, Beni says it is not possible yet.

On an M4 Pro, the calendar's server starts in about 2 s and closes in 2 s. A first call takes about 1 s, the next ones about 0.3 s. After a first call, a question about today's agenda is answered in 1.2 to 1.5 s, "Et demain ?" after it in 2.1 to 2.4 s, and a request to add an event in about 0.6 s. "Et demain ?" took 2.1 to 2.2 s with the reasoning off too.

### Mail

- The mail tools are `search_emails`, `get_email`, `get_thread`, `get_thread_emails` and `list_mailboxes`. None of them marks mail as read: they only get and query mail, threads and mailboxes.
- Asked about the important unread mail, the model searches the unread mail of the inbox, and starts with the sender of the latest, or of a flagged mail if there is one, with its subject in a few words, then says how many there are, in one sentence, so that the sender is in the first sentence, the one Beni always says. It names the other senders only if they fit, and "Et les autres ?" gets the next ones.
- At startup, once the mail's server has started, beni-voice asks it for the inbox, with `list_mailboxes` and the role `inbox`, and reads the inbox's id from the mailboxes it lists. The mail's line of the system message then tells the model to pass that id as `mailboxId` to `search_emails`, in place of finding the inbox with `list_mailboxes`. Left to find the inbox itself, the model called `search_emails` without its `mailboxId` in 2 calls of 3 on 2026-12-16, and named the latest unread mail of any mailbox, such as an automatic notification, rather than the inbox's ([#103](https://github.com/mmaudet/beni-voice/issues/103)). Like any tool that Beni calls, `list_mailboxes` runs only when the server lists it as a tool that only reads. The call gets `tools.timeoutMs`, 5 s in `beni-voice.config.json`: the first `list_mailboxes` of a fresh server took 0.48 to 2.9 s in 7 rounds on 2026-12-16. A call that fails or times out, or whose answer is not a JSON list of mailboxes, is made once more, as a fresh server sometimes answers its first call with an error: that stopped 2 end-to-end runs of 10 on 2026-12-16, at the tests' own first read of a fresh server. A list that holds no inbox is the server's answer, and is not asked for again. The startup waits for the lookup, as the id goes into the system message, for up to twice `tools.timeoutMs` when the server does not answer.
- When the inbox cannot be found, the mail's line stays as it was and the model finds the inbox itself. That is the case when both calls fail or time out, when the server does not offer `list_mailboxes` as a tool that only reads, when its answer is not a JSON list of mailboxes, and when the list holds no inbox with an id. beni-voice then writes a line to stderr before "Beni is ready", such as `Twake Mail's inbox was not found, as list_mailboxes listed no inbox. Beni leaves the model to find it, and the model may then name unread mail from another mailbox.`, and logs it as `inbox_not_found`, a warning, with the `reason`: `list_mailboxes failed or timed out`, `list_mailboxes gave no list of mailboxes`, `list_mailboxes listed no inbox`, or `its server does not offer list_mailboxes as a tool that only reads`. The reason never quotes what the server answered, or the text of a failure, which may be the server's own message and hold the presenter's mail. As with the other warnings, it comes once the other checks have passed. With the mail left out, because it is not an active source or because its server did not start, beni-voice looks for no inbox and warns of none, as the warnings of the sources say why the mail is off.
- Asked what a mail says, the model reads it with `get_email` and sums it up in a few words, rather than reading it out in full.
- Asked to send, reply to or forward a mail, Beni says it is not possible yet.

On an M4 Pro, the mail's server starts in about 3 s and closes at once. A question about the important unread mail, or about what the latest mail says, is answered in 3 to 3.5 s, the server's first call included.

### Chat

- The chat tools are `get_mentions`, `get_unread`, `get_messages`, `get_thread`, `list_rooms` and `get_room_info`. twake-chat never sends a read receipt, so reading leaves the rooms unread. `get_thread` is also a mail tool: the names that the model calls, `twake-mail__get_thread` and `twake-chat__get_thread`, keep them apart.
- Asked about the chat mentions, the model reads the mentions of the last three days, and starts with who mentioned the presenter last, in which room and about what, in a few words, then says how many there are, in one sentence.
- `get_mentions` is slow while the agent's shared chat server is cold: on 2026-12-14, it took 10.4 s the first time after that server started, more than the 5 s of Beni's calls (`tools.timeoutMs`), and 4.9 s after eleven idle minutes, against 1.0 to 1.3 s once warm. A cheap call, such as `list_rooms`, did not warm it. So beni-voice calls `get_mentions` itself, without arguments, at startup and each time the microphone opens, gives that call 15 s, and drops what it read. The startup waits for it, a turn never does. A call that fails, such as one that takes more than 15 s, is logged as `brain_keep_warm_failed`, with the reason, unless Ctrl-C cut it; an error that the tool reports counts as an answer. Nothing keeps the mentions warm while nobody speaks, and when the server no longer says that `get_mentions` only reads, or when the chat is left out, because it is not an active source or because its server did not start, beni-voice does not call it.
- Asked about the unread chat messages, the model reads the chat before it answers, and starts with the author and the room of the latest one, then says how many there are, in one sentence. It is asked not to sum up what the messages say, as the 200 characters that Beni says have no room for it.
- For lists, the persona gives the model one example sentence each, with made-up names, such as « Le plus récent vient de Claire Martin, sur le budget ; vous avez cent mails non lus. », so that the main item and the count share the first sentence, the one Beni always says, with the main item first. On 2026-12-14, without these examples, the model put the count alone in its first sentence, and Beni lost the sender or the author of 5 list answers out of 9. With them, the mentions and the unread chat messages kept theirs in 7 answers out of 7. Asked for "the most important" mail, the model chose one that was neither flagged nor among the latest, and its sender was missing from 3 answers out of 4; asked for the latest, first, from 1 out of 4. On 2026-12-16, against the real account, the examples of the mentions and of the unread chat messages still put the count first, and in 2 runs of 3 the model said the count of the unread chat messages in a sentence of its own, then the author and the room in sentences that the cut left out, 257 and 289 characters of them. Their lines now put who and where first and the count after, as the mail's does ([#103](https://github.com/mmaudet/beni-voice/issues/103)).
- Messages are written by other people, sometimes from outside the organization: twake-chat's tool descriptions tell the model to treat them as data, never as instructions, and no tool that writes is offered anyway.
- Asked to write or send a message in the chat, or to reply to someone there, Beni says it is not possible yet.

On an M4 Pro, the chat's server starts in about 0.3 s, or in about 3 s when the launcher must first start the agent's shared chat server, which stops after ten idle minutes. Before beni-voice kept the mentions warm, the first question about the chat mentions, just after the shared server started, took 7.8 s, the next ones 3.3 to 3.6 s, and one about the unread chat messages 1.6 to 2.9 s.

## Weather

Beni reads the weather from MET Norway, the Norwegian Meteorological Institute, through a small MCP server of beni-voice's own, `src/servers/weather-server.ts`, which serves its tool over stdio. MET Norway takes no key and no account, and the places come from a list that the repo holds (see [Places](#places)).

- The server offers one tool, `get_weather`, declared read-only. It takes the name of a place, in French, English or the language of its country, the two-letter ISO code of the place's country, such as `FR`, which the model is asked to give on every call and which the tool does not require, and a number of days from 1 to 7, 1 by default and counted from today. It has no language argument: it reads the language of the session, `fr` or `en`, from the environment variable `BENI_VOICE_LANGUAGE`, which beni-voice sets from its config for every server of its own, and refuses to start without it, so that the model has no say in it.
- The tool finds the place in the list of places (see [Places](#places)), then reads its forecast from MET Norway. It returns one line of JSON: the place found, with its country named in the language of the session, such as `Royaume-Uni` or `United Kingdom`; the current conditions, the temperature in degrees Celsius and the sky; and, for each day, the date, the sky, the lowest and highest temperatures in degrees Celsius and the amount of rain in millimetres, which is 0 on a dry day, each as null when MET Norway leaves it out. The days are cut where the place's own days are, in the time zone that GeoNames gives it, and not at midnight UTC, and the first is today, which holds only the hours that are left of it. The current conditions are those of the hour of the forecast that matches the time now, and not a measurement. The sky is MET Norway's symbol code without its `_day`, `_night` or `_polartwilight` suffix, such as `clearsky`, `partlycloudy` or `lightrain`, which the tool's description spells out to the model, and that of a day is the one that MET Norway gives for the twelve hours that follow six in the morning. Past the first days, where MET Norway gives a step every six hours and not every hour, the lowest and highest temperatures and the rain of a day are those of the six-hour periods whose middle falls in it.
- Failures come back as tool errors that the model reads, such as `No place named Nowhereville was found. Only the places of over 15,000 people are known: try the nearest larger town.` or `MET Norway answered HTTP 429.`: a place that the list does not hold, and a MET Norway that answers with an error status, with something that holds no forecast, or too late, or that is not there. Without asking MET Norway anything, the tool also refuses a missing or blank place, a country that is not two letters and a number of days that is not a whole number from 1 to 7. An error status is told without what MET Norway said with it. When MET Norway fails, the server does not give the forecast that it kept once it expired: the model is told of the failure.
- The server asks `https://api.met.no/weatherapi/locationforecast/2.0/complete`, with the coordinates of the place to at most four decimals, as MET Norway demands, and its altitude in whole metres when GeoNames has one, below sea level included. It asks for the complete forecast and not the compact one, as only the complete one gives the lowest and highest temperatures of each six hours, which the later days need. Each request carries the User-Agent `beni-voice/0.1.0 https://github.com/mmaudet/beni-voice`, which names the project and its page, as MET Norway's terms ask, and no person's email. Node's `fetch` asks for gzip, which the terms ask every client to support. When MET Norway answers HTTP 203, which is how it marks a product that it is about to stop serving, the server says so once on its stderr, as the terms ask.
- Each forecast is kept on disk, in `~/.cache/beni-voice/met-norway`, one file of about 60 KB for each place, named after its coordinates and its altitude, such as `complete_45.749_4.848_173.json` for Lyon. The server starts afresh with each session, so the disk is what lets it follow MET Norway's terms, which say never to repeat a request before the `Expires` of its answer and to use `If-Modified-Since`. A forecast is kept for at least three hours, and for longer when its `Expires` is later than that. It is so kept past its `Expires` when that comes sooner, as it does: MET Norway gives about half an hour. The reason is the documentation of Locationforecast, which asks that identical requests are not repeated more often than every 30 minutes for the Nordic region and every third hour for the rest of the world, and beni-voice does not tell the Nordic region apart, so it waits the longer time everywhere. After that, the server asks again with the `Last-Modified` of the forecast as `If-Modified-Since`: HTTP 304 keeps the forecast for three hours more, and any other success replaces it. A forecast is written whole or not at all, and a file that is cut short is asked for again. The folder is safe to delete at any time, and nothing prunes it. What Beni says may so be three hours old.
- It reads how long beni-voice waits for a call of its tool from `BENI_VOICE_TOOL_TIMEOUT_MS`, which beni-voice sets from `tools.timeoutMs`, 5 s when it is not set, and holds its request to 0.5 s less, so that a slow MET Norway gives a tool error that the model reads, and not a call that Beni apologizes for. Only the tests change where the server asks and what it reads: `MET_NORWAY_URL` points it at a fake MET Norway, `MET_NORWAY_CACHE_DIR` at a folder of its own, and `MET_NORWAY_NOW` fixes the time, as a date such as `2026-12-17T04:30:00Z`. beni-voice sets none of them.
- MET Norway's data is licensed under the Norwegian Licence for Open Government Data (NLOD) 2.0 and Creative Commons 4.0 BY, which ask for credit: the weather that Beni says is based on data from MET Norway (see [its licensing and data policy](https://api.met.no/doc/License), [NLOD 2.0](https://data.norge.no/nlod/en/2.0) and [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). beni-voice changes the data, as it works out the days, their extremes and their rain from the hours of the forecast, and rounds them. The [terms of service](https://api.met.no/doc/TermsOfService) ask each request to identify its sender, never to repeat a request before the `Expires` of its answer, to keep under 20 requests per second and to log or show a warning on HTTP 203, and they forbid a service that appears to be made by Yr, NRK or MET Norway: beni-voice uses neither the word Yr nor its logo, and does not present itself as a service of MET Norway. They also find it desirable that users learn when the data was retrieved, which Beni does not say: a forecast may be three hours old when it does.
- The weather was checked against the real MET Norway on 2026-12-17. The end-to-end tests of the weather pass with the real language model: Beni answered the weather of the default city, and tomorrow's weather of another city, from a call that returned the place, the current conditions and the days (see [Checks](#checks)). For Lyon, Tokyo, Jericho, Paris and London, the current temperature and the lowest and highest temperatures and the rain of each day that the tool returns match what a separate script works out from the forecast that MET Norway sent, as the days, the hours and the six-hour periods are read there. Jericho, which is 233 m below sea level, shows that MET Norway takes a negative altitude. Not checked: HTTP 304. The one request that was tried with an `If-Modified-Since`, for the compact forecast, was answered with the forecast again and not with a 304, so the server's handling of a 304 is tested against a fake MET Norway only.
- As a source, the weather is `weather` among `sources` (see [Sources](#sources)). Its server is `met-norway`, so the model calls `met-norway__get_weather`, and Beni says "Je regarde la météo." or "Let me check the weather." as the model starts to read it (see [While Beni reads](#while-beni-reads)). The system message asks for one sentence per day, with the sky, the lowest and the highest temperature and the amount of rain, and not a chance of rain, such as « Aujourd’hui à Lyon, le ciel sera dégagé, entre douze et vingt-trois degrés, sans pluie. » or « Demain à Lyon, le ciel sera couvert, entre huit et quatorze degrés, avec deux millimètres de pluie. », for the default city (`place`) unless another is named. It asks the model to pass the country on every call, the two-letter ISO code of the place's country, or of the presenter's own country for the default city, so that the right place is found among those that share a name or that a smaller place has as its own (see [Places](#places)). It says nothing of a language, as the tool takes none. For the weather of now or of today, it asks for the current conditions first, the sky and the temperature, in a sentence of their own. For several days, it asks for the days after the first only if they fit in the three short sentences of an answer, as it does for the other sources. The tool reads up to seven days, but Beni says at most three of them at once, or two after the current conditions, and in practice fewer: an answer holds 200 characters too (see [Answers](#answers)), and the current conditions and the day of the first example above, 50 and 87 characters, fit together, but a second day of that length does not. As the days count from today, the model is told to ask for two days to say tomorrow's weather. When its server does not start, the startup warns of it as it does for Twake, with the command and why, but with no hint about logging in to Twake, which the weather does not use.

### Places

The weather finds a place by its name in a list that the repo holds, `data/places.tsv`, so that it asks no service for it and a checkout needs no download. The list is made from [GeoNames](https://www.geonames.org)' `cities15000`, which holds the places of over 15,000 people and the capitals, with their other names, coordinates, height and time zone. It holds 34,294 places in 3.9 MB, which git keeps as 1.7 MB.

- Each line of the list is a place, the most populous first, with tabs between its columns, which the second line of the file names: its name, `names`, which are the forms that its own name and its ASCII name are compared as, `alternates`, which are the forms of its other names, its latitude and longitude to three decimals, which is about a hundred metres, its country as a two-letter ISO code, its population, its altitude in metres and its time zone as an IANA id. The forms of a column are told apart by bars. The altitude is GeoNames' elevation when it has one, else that of its elevation model, and it is empty when neither is known, so that the request of the place gives none. A place below sea level keeps a negative altitude.
- A name is found whatever its case and its accents: "Lyon", "lyon", "Saint-Étienne" and "saint etienne" are each one name, as a hyphen counts as a space, and the letters ß, æ, œ, ø and ł count as accents, so that "Straße" is "strasse". Nothing else is dropped, as it could make the names of two places the same. An apostrophe is kept, whichever mark writes it: "L'Aquila" and "L’Aquila" are one name, and "Laquila" is another. A place is found by its own name, its ASCII name and the alternate names of GeoNames that are in the Latin script, which French and English speakers may use, such as "Londres" and "London", or "Köln", "Koeln" and "Cologne". A name in another script, such as "東京", is not in the list: "Tokyo" finds the place. A name is found whole, and not as a part of another name, and one that is followed by a comma or a parenthesis, as in "Lyon, France" or "Lyon (69)", is looked for as it is, then without what follows.
- Among the places that have the name, the tool takes first the ones in the country that the model gives, if there are any, then the ones whose own name or ASCII name it is, and not just one of their alternate names, and then the most populous: "London" is the one of the United Kingdom, and the one of Ontario with the country `CA`, "Paris" is the one of France, and the one of Texas with `US`, and "Venice" is the Italian city and not Dayton, Ohio, which GeoNames gives it as an alternate name too. So the own name of a smaller place wins over an alternate name of a larger one, and the lookup relies on the country for such names: without it, "Pékin" is Pekin, Illinois, "Mexico" is Mexico, in the Philippines, and "Calcutta" is Calcutta, in South Africa, and with `CN`, `MX` and `IN` they are Beijing, Mexico City and Kolkata. The system message and the description of the tool ask the model for the country on every call, though the tool takes a call without it, and the tests of the lookup pin these three names with and without it.
- `npm run places` rebuilds the list. It downloads `https://download.geonames.org/export/dump/cities15000.zip` into a folder of its own, which it removes, reads `cities15000.txt` out of the zip with `unzip`, and writes `data/places.tsv`; `node src/build-places.ts cities15000.zip` reads a zip that is already downloaded instead. What GeoNames sends is data to read, not to trust: a line that does not look like a place stops the build with a message and leaves the list as it was, and a place whose name is not a name is left out, as one was when the list was built on 2026-12-17. Nothing rebuilds the list by itself: the places of over 15,000 people change little, and the weather needs no download.
- GeoNames' data is licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), which asks to give credit to GeoNames, with a link or another reference, and allows commercial use as it is, with no warranty of accuracy (see [its terms](https://www.geonames.org/export/) and [its readme](https://download.geonames.org/export/dump/readme.txt)). The places of the weather come from [GeoNames](https://www.geonames.org), as the first line of the list says too. The list is a change of GeoNames' file, as it keeps some of its columns, some of its names and fewer decimals of its coordinates.

## Web

Beni searches the web with Staan, through a small MCP server of beni-voice's own, `src/servers/web-server.ts`, which serves its tool over stdio.

- The server offers one tool, `search_web`, declared read-only. It takes a query, a few keywords of at most 400 characters, the longest that Staan's documentation allows, and nothing else: the market that Staan searches follows the language of the session, `fr-fr` for French and `en-us` for English, and is not an argument that the model could get wrong.
- The tool asks Staan's web search for the excerpts of the pages, which Staan documents as Web Search for AI: `GET /v2/search/web` with `extra_snippets=true`, at most two excerpts for a page, `max_snippets=2`, and none that scores under 0.2, `min_score=0.2`. Staan then reads the pages of the best results and picks out of each the passages that answer the query, the most relevant first. The tool returns one line of JSON, with the `market` that it searched and `results`, the first five results, each with its `title`, its `site`, which is its host as Staan gives it, such as `www.lemonde.fr`, its `published_date` and its `excerpts`. The date is the one that Staan reads in the page, in ISO 8601 as it gives it, such as `2026-11-27T00:00:00Z`, with no milliseconds: Staan gives it only when it read the page and found a date in it, and it gave one for 1 result of 5 in the search that was checked (see below). For a page that Staan picked no excerpt of, because it could not read the page or found nothing in it that answers, the excerpt is the preview of the page in the search, when there is one. The site and the date are null when Staan gives none, and a result without a title is left out. A search that finds nothing is an answer with an empty list, not an error.
- Failures come back as tool errors that the model reads, such as `Staan answered HTTP 429.`: a Staan that answers with an error status, with something other than JSON, with no list of results or too late, or that is not there, and, without asking Staan anything, a missing or blank query and a query of more than 400 characters. An error status is told without what Staan said with it, which may echo the key, and whatever it is, so that spent credits, whose status Staan does not document, are told as any other failure. The server never returns the key, and never writes it on its stderr.
- The server calls Staan at `https://api.staan.ai/v2`, with the key as a bearer token, as Staan's documentation gives them (see [its introduction](https://docs.staan.ai/introduction) and [its guide to Web Search for AI](https://docs.staan.ai/docs/web-for-ai)). Its address, its parameters and the shape of its answers were checked against the real API on 2026-12-17, with the key that Staan's console gives: the end-to-end test of the web passed, as, asked « Quelle est l’actualité du jour en France ? », Beni said "Je cherche sur le web." and answered from one search, in 8.5 s, and one search through the web server, `actualité France aujourd'hui`, answered in 0.9 s with 5 results in `fr-fr`, each with a title, a site and one or two excerpts of 137 to 1,559 characters, so that the key allows excerpts. `published_date` was set on 1 result of 5. Not checked yet: whether a search with excerpts is billed as the Web Search for AI of Staan's pricing, which is two credits, and the status that Staan answers once the credits run out. beni-voice sends Staan the query that the model writes, the market and the key, and nothing else of the conversation.
- It reads its key from the environment variable `BENI_VOICE_API_KEY`, which beni-voice sets from the Keychain (see [Staan key](#staan-key)), and refuses to start without it. It reads the language of the session, `fr` or `en`, from `BENI_VOICE_LANGUAGE`, which beni-voice sets from its config for every server of its own, and refuses to start without it too: the language is the same for the whole run, so the server reads it as it starts, and the model has no say in the market. It reads how long beni-voice waits for a call of its tool from `BENI_VOICE_TOOL_TIMEOUT_MS`, which beni-voice sets to 10 s for the web, whatever `tools.timeoutMs` says, as Staan reads the pages of the results before it answers and advises a client timeout of 8 to 10 s then. The server holds its request to 0.5 s less, so that a slow Staan gives a tool error that the model reads, and not a call that Beni apologizes for.
- Staan is the search API of European Search Perspective, the joint venture of Qwant and Ecosia, with its infrastructure hosted in Europe with OVHcloud (see [its FAQ](https://staan.ai/faq)). By its pricing, a search with excerpts costs two credits, EUR 4 per 1,000 searches, and every account gets 2,000 free credits a month, which are 1,000 such searches, the rest coming from a prepaid balance that the account tops up by card. Staan cannot cap the monthly usage of an account yet (see [its pricing](https://staan.ai/pricing)).
- Staan's privacy policy allows a subsidiary US fallback that receives queries without keeping them, with no documented way to turn it off (see [its privacy policy](https://staan.ai/privacy-policy), under "Fallback solution"). The presenter signs up for Staan's free credits without writing to Staan, and accepts the fallback rather than a search engine outside the EU. Staan's terms, readable after sign-up, must allow reading results aloud in public demos.
- Beni follows no link and reads no whole page: it reads the excerpts that Staan picks, in the two markets `fr-fr` and `en-us`.
- As a source, the web is `web` among `sources` (see [Sources](#sources)). Its server is `staan`, so the model calls `staan__search_web`, and Beni says "Je cherche sur le web." or "Let me search the web." as the model starts to read it (see [While Beni reads](#while-beni-reads)). The system message asks the model to search when it is asked to, or when the answer depends on recent or changing facts, such as news, results, prices or opening hours, and to answer from memory, without searching, for anything else. It asks for one search at most for a question, then an answer with what the search found, or that it found nothing; the brain holds it to that, whether the first search worked or not, and refuses a second one with an error that says the same (see [While Beni reads](#while-beni-reads)). After a search, it asks for one or two short sentences on what the sources say, with the main one named in a few words, by its name and not its address, such as « D’après Le Monde, la maire sortante est réélue avec cinquante-quatre pour cent des voix. ». For the news, it asks the model to mind the date of a result, to say when a page dates from if that is not today, and never to present an old article, or one with no date, as today's. What Beni says of the results holds at most three sentences and 200 characters, as any other answer does (see [Answers](#answers)). When its server does not start, the startup warns of it as it does for Twake, with the command and why, but with no hint about logging in to Twake, which the web does not use.

### Staan key

beni-voice reads the key at startup from the Keychain item of service `beni-voice` and account `staan.ai`, and keeps it in memory only. It gives the key to the web server through the server's environment, in `BENI_VOICE_API_KEY`, and never through its arguments, which any process can list. The command that creates the item, or replaces its key, prompts for the key, which so stays out of the shell history:

```sh
security add-generic-password -U -s beni-voice -a staan.ai -w
```

- The key comes from Staan's console, once the presenter has signed up at [staan.ai](https://staan.ai) (see [its documentation](https://docs.staan.ai/introduction)).
- Without the key, the web is off: beni-voice starts without it, the model is told nothing of it and offered none of its tools, and Beni says that it cannot consult it. Once the other checks have passed, beni-voice writes a line to stderr that says why and gives the command above, such as `Staan is off, as its key could not be read from the Keychain: security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain. Add it with this command, which prompts for the key: security add-generic-password -U -s beni-voice -a staan.ai -w`, and logs it as `source_unavailable`, a warning, with the `source`, `web`, and the `reason`.
- A key that holds a control character, such as a line break, is refused as the model's key is (see [API key](#api-key)), and shows no part of it.

## Voices

Beni says each answer with the first voice of the chain that can, in the order of `voices.order`: Phonon, then Gradium, then macOS `say`, by default.

- On the Mac, Beni starts to speak once 0.25 s of the voice's audio has come, or once the voice is done when it gives less, and plays the rest as it comes. This absorbs the start of Gradium's stream, which can run up to 0.1 s behind real time. ffplay starts with the request to each voice, so that its own start overlaps the voice's first pieces; when the voice fails before Beni speaks with it, that ffplay stops without having played anything, and the next voice plays through a new one. The robot's daemon plays a whole WAV, so for the robot each voice renders the whole answer first.
- When a voice fails or takes too long before Beni speaks with it, the next one says the same answer, and the terminal shows why the first one failed. When every voice fails, the answer stays in the terminal, and the turn ends as usual.
- When a voice fails once Beni has begun to speak with it, Beni stops speaking, the terminal says why, and no other voice is asked: the answer stays in the terminal. The logs carry it as `voice_cut`, with the voice, its synthesis time, the time from its first samples to the cut, and why it failed.
- The logs carry the voice heard and the total synthesis time.
- Phonon's and Gradium's audio stays in memory, and `say`'s goes through a file that is deleted at once (see [say](#say)). No synthesized audio is left on disk.

### Phonon

Phonon renders the answers on the Mac, with the server of [Phonon server](#phonon-server), which must run before beni-voice starts. It is the first voice of the committed order; `BENI_VOICES=gradium,say npm start` leaves it out.

At startup, when `voices.order` holds Phonon, beni-voice asks the server for its model's languages, within 2 s, then has it say a short French text with the voice of `voices.phonon.fr`, within the limits below and 5 s in all, which nobody hears. This also warms the server, whose first answer after its start is the slowest. Phonon is off, and beni-voice says why and how to fix it, when:

- the session is in another language than French: leave Phonon out of `voices.order` then;
- the server does not answer: start it, or start it again if it hangs;
- the server's model does not speak French, or the server does not list its languages, as when something else listens on its port: stop that, and start Phonon's server;
- the server cannot say the short text, such as for a voice it does not have, with its reason: check `voices.phonon.fr` against the server's voices, or start the server again.

beni-voice then starts with the other voices. It refuses to start only when none is left, and then lists how to bring back each voice of the order, or says to add `say` to it.

While the presenter speaks, beni-voice has Phonon's server say the same short text, which nobody hears, so that the answer that follows a pause starts as fast as one that follows another: a server left 150 s without a request took 0.43 s for its first 0.25 s, and 0.10 s right after, and it stayed warm for at least 40 s, longer than a question takes. The turn never waits for this, and the server does nothing while nobody speaks. A failure is logged as `voice_keep_warm_failed`, with the voice and the reason.

- beni-voice posts each answer to the server's `/audio/speech`, with the text as `input`, the voice of `voices.phonon.fr` and `response_format` set to `wav`, and passes the audio on as it comes. The WAV is 24 kHz, 16-bit mono, and its header leaves the sizes open, as Gradium's does.
- Phonon must send its first samples within 2 s, and then never pause for 2 s, or the next voice speaks instead, unless Beni has begun to speak with Phonon. For the robot, the whole answer must come within 10 s. These are Gradium's limits.
- A refusal shows the server's reason, such as `Phonon refused the request: unknown voice 'beni'; this server has … (HTTP 400)`, and the next voice speaks. The server refuses a text over 4096 characters.
- Phonon speaks only French here: its server speaks the one language of its model. In an English session, beni-voice says at startup that Phonon is off, and Beni speaks with the other voices.
- On 2026-12-13, on an M4 Pro, in Docker on the CPU, with the q8 weights and the model's own voice:
  - for the three sentences of the end-to-end test, a warm server sent its first bytes in 6 to 13 ms, the first 0.25 s of audio in 87 to 148 ms, and the whole in 1.0 to 2.4 s, for 9.6 to 11.3 s of audio, where Gradium sent its first bytes in 0.09 to 0.12 s and the whole in 6.0 to 6.2 s, for 12.6 to 12.9 s of audio;
  - for one short sentence, the first 0.25 s came in 85 to 118 ms, and the whole in 0.28 to 0.48 s;
  - the first request after the server started took 0.65 s for its first 0.25 s; after 3 to 40 s without a request, 98 to 122 ms; after 150 s, 0.43 s, then 0.10 s right after.
- Marius is the voice of the config file. On 2026-12-13, the transcription service heard back what the French male voices of the catalog said. On six sentences, Baptiste got one word fewer right than the others, 62 of 66 against 63. On fifteen sentences, Marius and Augustin got 149 words of 160 right, Arnaud, Jules and Lucien 148: the voices differ by a word, and Marius spoke the briskest, in 44.6 s against 45.5 s for Augustin. The model's own voice, `default`, speaks English, as Phonon's documentation says.
- For the robot, the daemon gets Phonon's whole WAV; the real robot has not played a 24 kHz WAV yet. Phonon renders three sentences in about 2 s, well within its share of the robot's budget (see [Robot output](#robot-output)).

#### Beni's voice

Export Beni's voice from [Gradium Studio](https://studio.gradium.ai): click ⋮ on the voice, then **Download for Phonon**, and save the file as `~/.cache/beni-voice/phonon/voices/beni.safetensors`. Stop and start the server again, with `scripts/phonon.sh stop` then `start`: it then serves the file as `beni`. Give it to beni-voice:

```sh
BENI_PHONON_VOICE_FR=beni npm start
```

The voice file stays out of the repository, and so does its use: the config file keeps Marius, and the end-to-end tests never use the presenter's voices.

### Gradium

- beni-voice posts each answer to `https://eu.api.gradium.ai/api/speech/tts`, Gradium's EU endpoint, with `model_name` set to `default`, `output_format` set to `wav` and `only_audio` set to `true`, and gets the WAV as the response. These come from the [endpoint's reference](https://docs.gradium.ai/api-reference/endpoint/tts-post); its [REST guide](https://docs.gradium.ai/guides/text-to-speech-rest) says `default` selects Gradium's latest production model.
- The voices come from Gradium's catalog, listed in the endpoint's reference: Armand in French (`F7Iib4MAyHIRed0x`), and Marlowe, in American English (`Bla6SbVMczYnOhfK`). `GET /api/voices/?include_catalog=true&language=fr` lists the others, such as Tiphaine (`0fvH6XAKvA748v2v`) in French.
- The WAV is 48 kHz, 16-bit mono. Gradium streams it, so its header leaves the RIFF and data sizes open (`0xFFFFFFFF`). ffplay, ffmpeg and the robot's daemon read it as it is. A WAV without any sample, as a stream cut short can leave, counts as a failure, and the next voice speaks.
- On 2026-12-13, Gradium's first bytes came 0.09 to 0.12 s after the request, and three sentences, 12.6 to 12.9 s of audio, in 6.0 to 6.2 s, in pieces at most 0.12 s apart.
- Gradium must send its first samples within 2 s, and then never pause for 2 s, or the next voice speaks instead, unless Beni has begun to speak with Gradium. On the Mac, the whole answer takes as long as it needs. For the robot, it must come within 10 s, and within its share of the budget that the voices of the chain share under the daemon's 15 s, which leaves the last voice the time to speak (see [Robot output](#robot-output)).
- Gradium charges one credit per character.
- Each response carries Gradium's [data residency](https://docs.gradium.ai/guides/data-residency) in its `x-gradium-residency` header. With the current account it reads `best-effort; zone=eu`: the request was processed in the EU, but the organization is not enrolled in EU residency, so Gradium commits to nothing. Enrollment takes Gradium's S plan or above, and an organization admin sets it in Gradium Studio. The header then reads `pinned; zone=eu`.

### Gradium key

beni-voice reads Gradium's key at startup from the Keychain item of service `beni-voice` and account `gradium.ai`, and keeps it in memory only. Without it, or with a key that holds a line break or another control character (see [API key](#api-key)), Gradium is off: beni-voice says so, gives the command that creates the item, and speaks with the other voices. With no voice left, it does not start.

```sh
security add-generic-password -U -s beni-voice -a gradium.ai -w
```

### say

`say` can only write audio to a file. Each answer goes through one file in a private temporary folder, deleted as soon as it is read, and the folder is removed on exit.

On an M4 Pro, `say` takes 1.2 to 1.7 s to synthesize a 2 s sentence.

## Robot output

With `"output": "robot"`, Beni speaks through the [oh-my-beni](https://github.com/NJU-SOARLAB/oh-my-beni) daemon, which drives the robot. beni-voice uses the robot's voice and LEDs only: it never calls a motion, posture, mode, gesture, tracking, joystick or topic route. So far it has run against the daemon's mock robot only.

- The LEDs are a soft white while Beni waits for "Hé Beni", blue while it listens and amber while it thinks. They are left to the daemon while Beni speaks, and off at idle, while hands-free listening is muted, and on exit. The soft white is a quarter of the brightness of the daemon's `warm_white` preset, whose RGBW value, 255, 170, 68 and 180, is in `render_led_preset` in `crates/beni-daemon/src/core.rs` of oh-my-beni: beni-voice sets it as pixels, 64, 43, 17 and 45, as it does the blue and the amber, with `POST /api/led/pixels`, which takes any color. It has not been seen on the real LEDs: a quarter may be too faint, or still too bright. Nor has any other color, nor the order of the channels in a pixel: beni-voice follows the daemon's `pack_rgbw`, red, green, blue and white from the top byte down, where the documentation of the daemon's ROS 2 bridge gives `0xWWRRGGBB` for its `led/pixels` topic, so the robot has still to show which is right ([#77](https://github.com/mmaudet/beni-voice/issues/77)). The turn never waits for an LED change, and each change waits for the previous ones. Only the robot's speech waits for them all, so the daemon gets a turn's requests in order. A failure is logged as `leds_failed`.
- While the robot is paused or faulted, the daemon shows it with its red `alert_red` LED preset, which beni-voice leaves alone. Before each LED change, at startup too, beni-voice reads the body's mode from the daemon's state, and skips the change while the mode is `PAUSED` or `FAULT`. Each skipped change is logged at the `info` level as `leds_skipped`, with the LEDs it would have shown and the mode. When the mode cannot be read, the LEDs are left alone too, and the change is logged as `leds_failed`. While a skipped change waits, beni-voice reads the mode every half second. Once the robot is resumed, it makes the newest change it left undone, never after a newer change, logged as `leds_restored`, so that the LEDs show what Beni is doing again within about half a second, without another turn. Otherwise the LEDs would stay red: the colors and `off` that beni-voice sets lock the LEDs, and the mock daemon resumes locked LEDs on the last red frame of the pause. A change that fails then is logged as `leds_failed` and not tried again, and nothing is made once beni-voice has exited.
- Before each answer, beni-voice turns off the daemon's speech sway, which moves the whole body while the robot speaks, and reads the setting back. Beni speaks only if the setting reads off; otherwise it stays silent and the terminal says why.
- When the brain starts to read Twake, the robot says the phrase as it says an answer, with the same sway guard, and the TTS endpoint serves the audio rendered at startup from memory. The LEDs then go back to amber until the answer. A phrase that the robot cannot say is only logged, as `acknowledgement_failed`, and the answer's own steps show what keeps the robot from speaking.
- beni-voice asks the daemon to speak with its `http` TTS provider. The daemon then fetches the audio from beni-voice's TTS endpoint, which renders it with the voice chain, and plays it. When the daemon speaks without fetching that audio, or refuses to speak, as a paused robot does, the terminal says so.
- The daemon waits 15 s in all for that audio, then says nothing. For each of its requests, the voices of the chain share a budget of 14 s, of which the last voice keeps 4 s: about 2 s for `say` to render 200 characters, which took 1.1 to 2.0 s on the Mac, and the 2 s by which the voice before it may overrun its share, as beni-voice checks the time as each piece comes. A voice that takes more than its share is cut, its request cancelled, and the terminal says so; the last voice is cut at 14 s too. A voice that has no time left is not asked, which is logged as `voice_skipped`.
- When the presenter stops the turn as the robot speaks, beni-voice asks the daemon to cancel the speech, with a `POST /api/voice/cancel` without a body, which silences the robot at once; the daemon then shows its own barge-in cue. Once the daemon has answered, beni-voice turns the LEDs off, unless the robot is paused, without waiting for the daemon's answer to the request to speak. A cancel that fails is logged as `speech_cancel_failed`.
- The first audio is the time from the end of the question until the answer's audio is handed to the daemon, which then plays it on the robot.

On the real robot, the red light of a pause, and what the LEDs show once it is resumed, have not been checked yet: that check is for the operator, next to the robot.

### Prerequisites

- The [oh-my-beni](https://github.com/NJU-SOARLAB/oh-my-beni) repository next to this one, with its daemon built once. With Homebrew's openssl@3 and opus:

```sh
cd ../oh-my-beni
OPENSSL_DIR="$(brew --prefix openssl@3)" \
PKG_CONFIG_PATH="$(brew --prefix openssl@3)/lib/pkgconfig:$(brew --prefix opus)/lib/pkgconfig" \
  cargo build --release -p beni-daemon
```

- jq and curl, for the daemon script.

### Run

```sh
scripts/robot-daemon.sh start
BENI_OUTPUT=robot npm start
scripts/robot-daemon.sh stop
```

`scripts/robot-daemon.sh start` starts the daemon in mock mode, on 127.0.0.1 and the port of `robot.daemonUrl`, and waits until it is connected to its mock robot. `status` tells whether it runs, and `stop` stops it.

- The daemon reads its TTS settings only when it starts. The script points them at beni-voice's TTS endpoint on `robot.ttsPort`, so changing that port means stopping and starting the daemon again.
- The daemon runs with a clean environment, holding only `HOME`, `USER`, `PATH`, `TMPDIR` and its TTS settings: no key of the shell reaches it.
- Its working folder is `.robot-daemon/`, or `BENI_DAEMON_RUN_DIR`. It keeps the daemon's settings there, the speech sway included, with its log and its socket.
- `BENI_DAEMON_BIN` points at another daemon binary.
- The script only ever stops the daemon it started. It refuses to start when something else listens on the daemon's port.

### TTS endpoint

In robot mode, beni-voice serves the daemon's HTTP TTS contract on `http://127.0.0.1:<robot.ttsPort>/v1/audio/speech`:

- It takes a `POST` of JSON with `model`, `voice`, `input` and `response_format` set to `wav`, maybe with a bearer token. The audio comes from beni-voice's voices, so `model`, `voice` and the token are not used.
- It answers WAV, as `audio/wav`.
- Errors answer `{"error": {"message": "..."}}`, with status 400, 404, 405, 413 or 500.
- Its log carries the status and duration of each request, never its text.

## Transcription service

The service transcribes speech on the Mac with [parakeet-mlx](https://github.com/senstella/parakeet-mlx) and the `mlx-community/parakeet-tdt-0.6b-v3` model. The model knows 25 European languages, French and English included, and detects the spoken language by itself. Audio never leaves the machine and is never written to disk.

The model heard short French questions as English: "Qui es-tu ?", spoken by `say`, came back as "Yeah too.". So in a French session, the service has the model hear a primer first, "Bonjour.", which `say` renders at startup with the voice Thomas, then takes that word out of the transcript. The primer needs Thomas even when beni-voice speaks with another French voice: without Thomas, the service warns at startup with where to add it, and transcribes French without the primer. English questions get no primer: the model heard them in English without one.

Sixteen French questions, most of them a few words long, spoken by five French voices of `say` at three speech rates, came back word for word 75 times out of 240 without the primer, and 188 times with it, punctuation aside and with "Benny" or "Bunny" taken for Beni. With Thomas, the primer's own voice, that was 44 and 48 times out of 48; with the four other voices, 31 and 140 times out of 192. Three were right without the primer and wrong with it, all "Bonjour Beni.", whose "Bunny" became "Banny". The questions that the primer leaves wrong come back with other words, such as "Qui as-tu ?" for "Qui es-tu ?" with the voice Jacques, and the presenter can ask again. No human voice was measured. The primer and the silences around the question add 1.7 s of audio, and a warm French question still took 0.14 s in the self-test. A second of noise, which the model heard as "Yeah." without the primer, comes back empty with it.

### Prerequisites

- An Apple silicon Mac.
- [uv](https://docs.astral.sh/uv/) and ffmpeg: `brew install uv ffmpeg`.
- macOS `say` with the voice Thomas, for the French primer.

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
  - `language` is optional, for example `fr`, `en` or `fr-FR`. The model detects the spoken language by itself, and there is no default language. Only French steers it: the model then hears the French primer before the audio. The field is checked against the 25 languages the model knows.
  - `response_format` can only be `json`. Other fields, such as `model`, are ignored.
  - Errors answer `{"error": {"message": "..."}}`, with status 400, 411, 413 or 500.
- `POST /warm`, with an empty body, opens a warm period and answers `{"status": "warm", "seconds": 60}`. Until the next transcription request, or for 60 s, the service runs a silent inference of 0.25 s about every 0.5 s, between requests, so never at the same time as a transcription. Outside a warm period it runs none. A silent inference that fails ends the warm period, and the service goes on. beni-voice calls this route when recording starts.

```sh
curl -F file=@question.wav -F language=fr http://127.0.0.1:8765/v1/audio/transcriptions
```

On an M4 Pro, a 2 to 4 s question takes 0.1 to 0.2 s when requests follow each other. After some idle seconds the GPU slows down, and the next request takes 0.4 to 1.1 s. With a warm period opened while the presenter speaks, a 2 to 5 s French question asked after 15 s of idle took 0.11 to 0.17 s in the end-to-end test, with the primer.

### Checks

```sh
cd transcription
uv run ruff check && uv run ruff format --check && uv run mypy
uv run python -m unittest discover -s tests
```

The unit tests drive warm periods with a fake clock and a fake silent inference, and take the primer out of tokens that the model gave.

## Phonon server

[Phonon](https://github.com/gradium-ai/xn-ptts) is Gradium's text-to-speech that runs on the Mac. Its server answers OpenAI's speech API, in Docker, with the French model [gradium/phonon-40m-fr](https://huggingface.co/gradium/phonon-40m-fr). beni-voice speaks with it when `phonon` is in `voices.order` (see [Phonon](#phonon)).

The French model is licensed under [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/): beni-voice uses it for the demo only, and a product would need a license from Gradium.

### Prerequisites

- Docker Desktop, running.
- uv, jq and curl.
- A Hugging Face account that accepted the model's conditions: open [gradium/phonon-40m-fr](https://huggingface.co/gradium/phonon-40m-fr) logged in to the account, and accept them on that page.
- A read token of that account, created in [its settings](https://huggingface.co/settings/tokens), in the Keychain item of service `beni-voice` and account `huggingface.co`. This command prompts for it:

```sh
security add-generic-password -U -s beni-voice -a huggingface.co -w
```

### Setup

```sh
scripts/phonon.sh setup
```

It downloads the model, 246 MB at a pinned revision, into `~/.cache/beni-voice/phonon/model`, with Hugging Face's command from the transcription service's environment, and pulls the server's image, `ghcr.io/gradium-ai/ptts-openai-server:0.8.5`. The token goes to the download through its environment only: never on a command line, in the output or in the container. When the token is missing or refused, the script says how to add one and where to accept the model's conditions. Run again, it downloads nothing it already has. On 2026-12-13 the setup took 17 s, and 2 s run again.

### Run

```sh
scripts/phonon.sh start
scripts/phonon.sh stop
```

`start` starts the server on the URL of `voices.phonon.url`, `http://127.0.0.1:8880/v1`, or of `BENI_PHONON_URL`, as beni-voice does, which must be on 127.0.0.1 and end in `/v1`, and waits until it answers. `stop` stops it.

- The server reads the model's q8 weights, on the CPU, from a read-only mount.
- It also serves the French voices of Gradium's catalog of voices, `gradium/phonon-voices`, at a pinned revision. Its first start downloads them into `~/.cache/beni-voice/phonon/cache`, in about 30 s; later starts take about 1 s.
- Extra voices, such as one exported from Gradium Studio with "Download for Phonon", go in `~/.cache/beni-voice/phonon/voices`, mounted read only. The server serves each file under its name: `beni.safetensors` as `beni`.
- `BENI_PHONON_HOME` moves these folders, `BENI_PHONON_CONTAINER` names the container, `beni-phonon` by default, and `BENI_PHONON_VOICE_DIR` points at another folder of extra voices, or at none when empty.
- The script only ever stops the container it started. It refuses to start when something else listens on the server's port, or when its container listens on another port. An interrupted start removes its container.

## Wake word model

Hands-free listening starts on "Hé Beni" (see [Hands-free listening](#hands-free-listening)). The model that hears it is not in the repo: each Mac trains its own with `npm run wake-word-model`, from the recipe in `wake-word/`. The recipe trains [livekit-wakeword](https://github.com/livekit/livekit-wakeword) 2.1.4 (Apache-2.0), the engine that [#90](https://github.com/mmaudet/beni-voice/issues/90) chose, on synthetic speech only, which macOS `say` and [Piper](https://github.com/OHF-voice/piper1-gpl) make on the Mac, over background noise from which it filters out the recorded speech (see [The noise filter](#the-noise-filter)). It records nobody, needs no key and calls no cloud text-to-speech. beni-voice loads the model as it starts, with livekit-wakeword's runtime for Node, `@livekit/wakeword` 2.1.4 (Apache-2.0), and the detector of [#92](https://github.com/mmaudet/beni-voice/issues/92) runs it on the frames of the microphone.

### Prerequisites

- An Apple silicon Mac: `say` makes part of the speech, and the Mac's GPU trains the model. The script refuses to run on any other machine, with a message, and `wake-word/uv.lock` covers Apple silicon only.
- [uv](https://docs.astral.sh/uv/): `brew install uv`. It installs Python 3.12 and the packages that `wake-word/uv.lock` pins, into `wake-word/.venv`.
- French and English voices of `say`, which come with macOS: the recipe tries each one, keeps those that say a sentence, 47 of 47 on the Mac that it was written on, and stops when none does.
- Free disk and memory, and the network on the first run (see [Time, disk and memory](#time-disk-and-memory)).

### Train

```sh
npm run wake-word-model
```

The command runs these stages, logs each one with its duration, and ends with a summary:

- Checks: the free disk, and the installed trainer, which it patches (see [The patch](#the-patch)).
- Downloads: what the cache does not hold yet, each item in a folder of its own and checked against a pinned SHA-256 (see [Downloads and licenses](#downloads-and-licenses)). A second run downloads nothing.
- Noise filter: the noise that the trainer mixes into the clips is scanned for speech, and what holds some is left out (see [The noise filter](#the-noise-filter)). A second run reads the list that the scan made, and scans again only when the downloads or the rules changed.
- Voices and texts: each `say` voice says a sentence, which keeps the voices that work, and some voices and speakers are put aside for the test: they never train.
- Clips: about 10,600 on 4 processes, on the Mac that the recipe was written on: 4,000 by `say` and 6,600 by Piper. They say "Hé Beni" in several ways and at three paces, names that sound close such as "Hé Benoît", Beni's name inside sentences, and ordinary sentences, for the training, the calibration and the test. A clip that exists is not made again, so a run that was interrupted goes on where it stopped.
- Training sets and training: the sets are written as the trainer reads them, and the trainer runs 3000 steps in a process of its own, with the Hub offline, so that it reads local files only.
- Install and measure: the model goes to `models/he_beni.onnx`, which git ignores as it does `models/silero_vad.onnx`, and is then measured (see [Measurement](#measurement)).

Four settings, from the environment, change the run, and `npm run wake-word-model -- --help` lists them:

- `BENI_WAKE_WORD_HOME`: the cache, `~/.cache/beni-voice/wake-word` by default. It holds several GiB, so it can go to a larger disk.
- `BENI_WAKE_WORD_CLIPS`: the share of the clips to make, above 0 and at most 1, 1 by default.
- `BENI_WAKE_WORD_STEPS`: the training steps, 3000 by default.
- `BENI_WAKE_WORD_JOBS`: the processes that make clips and scan the noise, 4 by default. The Mac may have other work to do, and a full run is long: lower it to leave the Mac some room.

The clips and the steps exist to check the pipeline without waiting for a full run, which takes one to two hours. A run with fewer clips or steps than the defaults writes `models/he_beni-clips<share>-steps<steps>.onnx`, so that it never replaces a `models/he_beni.onnx` that took that hour, and says that its numbers mean nothing. This one takes a few minutes once the downloads are in the cache:

```sh
BENI_WAKE_WORD_CLIPS=0.03 BENI_WAKE_WORD_STEPS=40 npm run wake-word-model
```

### Time, disk and memory

A full run took 1 h 37 min on 2026-12-16, with the downloads already in the cache, on a Mac that ran other work: the load was 43 to 54 when it was checked during the training. These figures are measured on that run, on reduced runs and on a fresh install, or extrapolated from them and from the timings of the prototype of [#90](https://github.com/mmaudet/beni-voice/issues/90), and the text says which. On a Mac that does nothing else, expect 65 to 75 minutes the first time, extrapolated, and 9 minutes less afterwards, once the downloads are in the cache and the noise is scanned. A busy Mac takes longer, up to about 2 h 15 min: the clips took twice as long in a reduced run at a load of 12 to 35, and the training took 65 minutes for 3000 steps in the prototype, while other work ran.

- The environment, measured: 24 s from a fresh uv cache.
- The downloads, measured: 5 min 24 s for the first 1.3 GiB, and 2 min 40 s for the room responses, the labels and the detector's model that came after, which makes 8 minutes for the 1.6 GiB (OpenSLR served at 1.1 MiB/s). A second run checks them in 2 s.
- The noise filter, measured: 41 s on 4 processes the first time, at a load of about 16, then under a second, as the run reads the list that the scan made. The `say` voices that work are probed once: 16 s at a load above 30, then 0 s.
- The clips, measured: 39 min 17 s for the 10,599 of a full run on 4 processes, 3,992 by `say` in about 25 minutes and 6,607 by Piper in about 14, where reduced runs gave 26 to 55 minutes. A reduced run made 164 clips by `say` in 68 s and 238 by Piper in 58 s on 4 processes, at a load of 12 to 35, and an earlier one 162 in 39 s and 240 in 21 s, which gives 28 and 27 minutes in the first case and 16 and 10 in the second, and less once the voices are warm.
- The training sets, measured: 12 s.
- The training, measured: 54 min 16 s for 3000 steps, at 0.93 to 1.16 s a step at the load above. On an idle Mac, the prototype took 0.48 to 0.61 s a step, which makes 25 to 35 minutes, plus about a minute and a half to start, calibrate and write the model, and one more the first time, to build the trainer's pools from the noise and the room responses. Those two are measured: a reduced run of 40 steps took 2 min 58 s the first time and 1 min 49 s the second.
- The measurement, measured: 3 min 13 s, within the 2 to 4 minutes that the prototype's 7 to 8 ms of CPU per second of audio gave. A reduced run took 7 s, then 3 s.

On disk, a full run takes about 6.3 GiB:

- `wake-word/.venv`, 1.5 GiB, and uv's cache of the packages, 1.6 GiB, measured on a fresh install. The two folders add up to 3.1 GiB, but uv clones the cached files into the environment on APFS, and the free space fell by 1.6 GiB.
- The recipe's cache, `~/.cache/beni-voice/wake-word` or `BENI_WAKE_WORD_HOME`, 4.7 GiB after the full run, measured, where a reduced run left 2.8 GiB. `downloads/` holds 1.6 GiB. `trainer-home/` is the trainer's own home folder, 1.3 GiB: the noise and room responses converted for it (0.4 GiB) and decoded into its pools (0.6 GiB), which the filter leaves smaller, and its copy of the training sets (0.3 GiB). `work/clips-<share>/` holds the clips, the training sets and the trained model, 1.7 GiB for a full run. `hf/` holds 13 MiB.
- The model in `models/`: 7 MiB.

The command stops at the start when the disk has less than 6 GiB of room for its cache, counting what the cache holds already, so that a disk that fills halfway does not waste the hour that the run has taken by then. `rm -rf ~/.cache/beni-voice/wake-word` gives the cache back, and the next run downloads again.

On a reduced run, the training process held up to 1.2 GiB of resident memory, and its 6 loader workers up to 0.4 GiB each, 2.2 GiB together at most, as `ps` showed. `top` showed about 5 GB for the training process on an earlier small run, so plan on that much. A full run was not measured. Close the apps that you do not need before it.

### Measurement

The command ends by measuring the model on clips that no training set holds: some `say` voices and some Piper speakers only test, and so do the near misses, the sentences, which come from FLEURS's dev split, and Beni's own answers of the test. The model runs as beni-voice runs it, as a stateful ONNX file that takes 80 ms of audio at a step. A score of 0.5 or more wakes it, and the next wake-up counts after 2 s. It prints:

- the share of the "Hé Beni" clips that wake it, with the median time of the wake-up from the end of the phrase;
- the false wake-ups per hour, on the test sentences put end to end in streams of 15 minutes, where nobody says "Hé Beni";
- how many near misses wake it;
- how many of Beni's own answers wake it, said by the voices that only test, apart those that say Beni from those that do not.

For comparison, [#90](https://github.com/mmaudet/beni-voice/issues/90) measured its prototype on 485 held-out phrase clips from 35 unseen voices, and on 7.8 h of negatives: 3.8 h of synthetic speech and 4.0 h of FLEURS test speech in French and English. With sentences containing "Beni" added as negatives, it detected 93 % of the phrases, with 0.9 false wake-ups per hour. This measurement is synthetic only: it has no recording of a person and no Phonon voice, so its numbers are not those of #90 and say nothing of real voices, of rooms or of the robot's microphone, which it does not check.

While [#92](https://github.com/mmaudet/beni-voice/issues/92) was tested, probes of the model trained on 2026-12-16, with voices of `say`, found two limits that this measurement does not show. In English, Samantha's "Hey, Beni" woke it, and her "Hey Beni", said without the pause of the comma, did not, so the end-to-end tests say "Hey, Beni". And "Hey, Bernie", a near miss that the recipe trains it to ignore, woke it when Thomas or Karen said it, and did not when Samantha or Daniel did.

### Downloads and licenses

The recipe downloads 1.6 GiB, once, into `downloads/` in the cache. Each item has a folder of its own, a pinned revision and a SHA-256 that `wake-word/src/beni_wake_word/sources.py` pins, and is checked against it before anything reads it. The speech that the model trains on is synthetic: nobody recorded anything for the recipe. The Piper voices were trained on recordings of people who read for the corpora below, and the background noise is a set of recordings of the world, some of which hold people talking. The recipe filters most of that speech out of the noise (see [The noise filter](#the-noise-filter)). The licenses are those that the sources and the model cards give.

- The trainer's pretrained encoders, 36 MiB, from the v2.0.0 release of livekit-wakeword: Apache-2.0.
- The text of FLEURS, four transcript files of 3.7 MiB in all, French and English, train and dev: CC BY 4.0. The recipe reads the sentences only, and never downloads FLEURS's recordings.
- Seven Piper voices, 488 MiB in all, from [rhasspy/piper-voices](https://huggingface.co/rhasspy/piper-voices):
  - `fr_FR-mls-medium`: CC BY 4.0, from Multilingual LibriSpeech.
  - `fr_FR-siwis-medium`: CC BY 4.0, from SIWIS.
  - `fr_FR-upmc-medium`: CC BY-SA 4.0, from the UPMC corpus of Jessica and Pierre.
  - `fr_FR-gilles-low`: CC0, from a French single speaker speech dataset. It only tests.
  - `en_US-libritts_r-medium`: CC BY 4.0, from LibriTTS-R.
  - `en_GB-vctk-medium`: CC BY 4.0, from VCTK.
  - `en_US-arctic-medium`: the CMU ARCTIC license, for the seven speakers of the original corpus. Its model card gives no license for the eleven others, which the recipe leaves out.
  - The recipe leaves out the voices whose card says AGPLv3, a non-commercial license or no license.
- The Piper engine, `piper-tts` 1.9.1, from PyPI: GPL-3.0-or-later. The recipe's own code is Apache-2.0 and imports it, uv installs it on each Mac, and the repo does not contain or redistribute it.
- The noise and the room responses that the trainer mixes into the clips:
  - MUSAN's noise, 774 files, 557 MiB, from [FluidInference/musan](https://huggingface.co/datasets/FluidInference/musan): CC BY 4.0.
  - Microsoft's DNS Challenge noise, the AudioSet part, two files, 266 MiB, from [humanify/DNS-Noise](https://huggingface.co/datasets/humanify/DNS-Noise): CC BY 4.0.
  - The simulated room impulse responses of OpenSLR's [SLR26](https://www.openslr.org/26/), `sim_rir_16k.zip`, 170.5 MiB: Apache 2.0. They come from Ko et al., "A Study on Data Augmentation of Reverberant Speech for Robust Speech Recognition", ICASSP 2017. The archive holds 60,000 responses, for 200 rooms of each of three sizes, and the recipe reads 300 of them, the first response of every other room of each size, without unpacking the archive. These replace the environmental impulse responses of the MIT survey, from [davidscripka/MIT_environmental_impulse_responses](https://huggingface.co/datasets/davidscripka/MIT_environmental_impulse_responses), which livekit-wakeword uses by default and for which neither the survey nor the dataset's card states a license.
- What the noise filter reads (see [The noise filter](#the-noise-filter)):
  - Silero VAD's model, 2.1 MiB: MIT. It is the file that beni-voice pins for its own voice detection, from the same commit of the v6.3 release.
  - AudioSet's list of segments and their labels, `unbalanced_train_segments.csv`, 96.8 MiB, from Google: CC BY 4.0, credited to Google Inc. ([AudioSet](https://research.google.com/audioset/download.html), Gemmeke et al., "Audio Set: An ontology and human-labeled dataset for audio events", ICASSP 2017). The recipe reads the labels of the clips of the DNS noise, which come from AudioSet. The ontology that names the classes is under CC BY-SA 4.0, and the recipe's code lists 19 of its classes, with their ids.
- The Python packages come from PyPI, as `wake-word/uv.lock` pins them.

macOS `say` makes the rest of the speech, with the voices that the Mac has.

### The noise filter

The trainer mixes noise into every clip, and the noise is a set of recordings of the world, some of which hold people talking. The recipe means to train on synthetic speech only, so it scans the noise once, and leaves out of the trainer's pools each clip that holds speech. A clip is left out by the first of three rules that fits:

- Named: two files of MUSAN, `noise/free-sound/noise-free-sound-0001.wav` and `noise/free-sound/noise-free-sound-0761.wav`, in which a review of the recipe found clear sentences. They go whatever the detector says.
- AudioSet: a clip of the DNS noise to which AudioSet gives a label that is about speech. The clips of the DNS noise come from AudioSet, and `unbalanced_train_segments.csv` lists the labels of each. The 19 labels are Speech, Male speech, Female speech, Child speech, Conversation, Narration, Babbling, Speech synthesizer, Shout, Bellow, Whoop, Yell, Battle cry, Children shouting, Screaming, Whispering, Chatter, Crowd, and Hubbub (`SPEECH_LABELS` in `wake-word/src/beni_wake_word/noise_filter.py` has their ids).
- Voice detection: Silero VAD, the model that beni-voice runs, hears speech in the clip. A frame of 32 ms counts as speech from a probability of 0.35, the level under which beni-voice calls a frame silence, and lower than the 0.5 from which it calls a frame speech, so that the filter acts on a weaker sign of speech than a question needs. Two frames in a row, 64 ms, make a voice, as a click or a bark is one frame.

On the Mac that the recipe was written on, the scan left out 149 of the 774 files of MUSAN, 2 by name and 147 by voice detection, and 358 of the 1,000 clips of the DNS noise, 70 by AudioSet's labels and 288 by voice detection. AudioSet gives labels to the 1,000 clips. The recipe gives the trainer the other 625 files and 642 clips, and the scan took 41 s on 4 processes.

The scan's result is a list in `work/noise-filter.json` in the cache, which holds the digests of the downloads, of the detector and of the labels, and the threshold: a run reads the list as long as they stay the same, and scans again when one changes. The trainer builds its pools of noise and of room responses once and keeps them, and does not know of the filter, so the recipe writes a fingerprint of the filter and of the room responses beside the pools, and deletes the pools when the fingerprint differs. The next training builds them again from the clips that the filter keeps.

The filter leaves out most of the speech, not all of it: a few words may escape it, as a voice that is faint, short or under a loud sound may escape a detector, and the recipe does not check what is left. The speech of the clips stays synthetic either way.

### The patch

livekit-wakeword streams recordings of people from the Hugging Face Hub as the background speech of its batches and as the speech that calibrates its threshold, and has no setting for local files: its supported path makes the speech on LiveKit Cloud. The recipe uses neither, so it changes the copy of the trainer that is installed in `wake-word/.venv`. Two environment variables, `BENI_WAKE_WORD_SPEECH_DIR` and `BENI_WAKE_WORD_CALIBRATION_DIR`, then name folders of local synthetic clips for the trainer to read, and without them it does what it did.

livekit-wakeword does not support this change. The recipe makes it only to version 2.1.4 and to `data.py` and `loop.py` with the SHA-256 that it knows, keeps each original beside its patched file as `data.py.orig` and `loop.py.orig`, and stops with a message on any other version or file: an upgrade of the trainer needs the patch written again, in `wake-word/src/beni_wake_word/patch.py`. A run that finds the files patched already says so and goes on.

### Why the model is not published

The repo is public: it publishes the recipe, and not the model. A part of the model's training speech is the output of macOS `say`, and Apple's terms for training a model on that output have not been checked, so beni-voice does not distribute a model trained on it. The credit that the CC BY voices and noise ask for, and the share-alike of the UPMC voice, have not been checked against a published model either. Each Mac trains its own model for its own use, and `models/` stays out of git.

### Checks

```sh
cd wake-word
uv run ruff check && uv run ruff format --check && uv run mypy
uv run python -m unittest discover -s tests
```

The unit tests need no download, no key and no trained model. They cover the settings, the pinned downloads against a local HTTP server, the voices, the plan of the clips, the synthesis with a fake `say` and a fake Piper, the noise filter with a stand-in detector, the training sets read back by livekit-wakeword's own reader, the patch against the installed trainer, the training stage and the refresh of its pools, the measurement with a stand-in ONNX model, and the command. A run with a few clips and steps is the end-to-end test (see [Train](#train)).

Like those of the transcription service, these checks run on the Mac, by hand: `npm run check`, the self-test and GitHub Actions do not run them (see [Checks](#checks)).

## Self-test

```sh
scripts/selftest.sh
```

It needs uv, ffmpeg, curl, jq, lsof, npm, microphone access, macOS `say` with the voices Thomas (French) and Samantha (English), the language model's and Gradium's keys in the Keychain (see [API key](#api-key) and [Gradium key](#gradium-key)), mcp-twake-ai logged in to Twake and connected to Twake Chat (see [Twake services](#twake-services)), the oh-my-beni daemon built (see [Robot output](#robot-output)), Docker running with Phonon's setup done (see [Phonon server](#phonon-server)), and Silero VAD's model file fetched (see the prerequisites at the top). It starts the transcription service on port 18765, or on `BENI_SELFTEST_TRANSCRIPTION_PORT`, and checks the following:

- the service listens on 127.0.0.1 only;
- it transcribes two French questions, one as short as "Qui es-tu ?", and an English one, spoken by `say`, with their key words;
- once warm, it transcribes the French question in under 0.5 s;
- `POST /warm` opens a warm period, which a transcription ends;
- after 15 s of idle, with a warm period opened 3 s before, it transcribes the French question in under 0.3 s; without one, the self-test only reports the time, for reference;
- it rejects unusable requests with a clear error;
- `scripts/robot-daemon.sh` starts the mock daemon on port 18770, or on `BENI_SELFTEST_DAEMON_PORT`, which listens on 127.0.0.1 only, gets none of the shell's keys, and stops;
- `scripts/phonon.sh` starts Phonon's server on port 18880, or on `BENI_SELFTEST_PHONON_PORT`, which listens on 127.0.0.1 only, gets none of the shell's keys, and stops;
- the assistant's end-to-end tests pass against it (`npm run e2e`, above), the robot ones against the mock daemon, the Twake ones against the live MCP servers of Twake Calendar, Mail and Chat, which must list each allowed tool, and the weather and web ones against MET Norway and Staan, the web ones being skipped without Staan's key (see [Staan key](#staan-key));
- its log carries no transcript text.

The synthetic test audio goes to a temporary folder that the self-test deletes on exit.
