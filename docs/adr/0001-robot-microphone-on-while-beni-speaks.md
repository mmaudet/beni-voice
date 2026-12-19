# The robot's microphone is on whenever Beni speaks through the robot

The robot plays audio only while its intercom is started, which turns its microphone on (nebi's `speaker.py`), and nebi-cockpit lets a client talk only once that client has started the intercom, which streams the microphone to it. So beni-voice accepts that the robot's microphone is on while Beni speaks through the robot. Since [#149](https://github.com/mmaudet/beni-voice/issues/149), that microphone is Beni's ear by default: its frames follow the rules of the Mac's, held in memory for the wake word, the voice detector and the transcription, and never written or logged. With `input: mac`, beni-voice drops each of them as it comes.

## Consequences

- The microphone is on while Beni speaks and for 3 s after, as the intercom stays started between phrases, and for 3 s at startup, when beni-voice checks the intercom. With hands-free listening through the robot (#149), it is on as long as beni-voice runs.
- Its audio reaches the Mac over the home Wi-Fi without nebi's encryption: per nebi's code, it comes as raw Opus on UCP's channel 2, on UDP port 9007, and MD-TS covers only nebi's Zenoh messages. A capture next to the real robot checks it ([#77](https://github.com/mmaudet/beni-voice/issues/77)).

## Considered options

- Beni speaks on the Mac's speaker, and the robot only shows its LEDs: the robot's microphone stays off, but Beni's voice is not the robot's.
- A text-to-speech engine inside nebi that fetches Beni's audio from beni-voice: the microphone turns on all the same, inside nebi-cockpit, and nebi-cockpit then needs a Python package of beni-voice's.
