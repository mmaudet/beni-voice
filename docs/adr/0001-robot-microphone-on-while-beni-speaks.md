# The robot's microphone is on whenever Beni speaks through the robot

The Beni robot plays audio only inside an intercom session opened with START_RECORD, which turns its microphone on (nebi's `speaker.py`), even for nebi's own speech, and nebi-cockpit's `/ws/intercom` lets a client talk only once it has started that session, which streams the robot's microphone to that client. So the nebi backend cannot give Beni its own voice on the robot without turning the robot's microphone on, and beni-voice accepts it. beni-voice keeps nothing of that microphone that it does not listen with: it drops each frame as it comes, and never writes or logs robot audio, the rules of the Mac's microphone. The robot sends that audio to the Mac as Opus over the home Wi-Fi, which nebi does not encrypt: per nebi's code, the microphone comes as raw Opus on UCP's channel 2, on UDP port 9007, and MD-TS encrypts only nebi's Zenoh messages, which a capture next to the real robot checks ([#77](https://github.com/mmaudet/beni-voice/issues/77)). With [#149](https://github.com/mmaudet/beni-voice/issues/149), the robot's microphone becomes Beni's ear by default, and hands-free listening then keeps it on as long as beni-voice runs.

## Considered options

- Beni speaks on the Mac's speaker, and the robot only shows its LEDs: the robot's microphone stays off, but Beni's voice is not the robot's.
- A text-to-speech engine inside nebi that fetches Beni's audio from beni-voice: the microphone turns on all the same, inside nebi-cockpit, and nebi-cockpit then needs a Python package of beni-voice's.
