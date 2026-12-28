import { IntercomFramer, type IntercomAudio } from '../audio/intercom-frames.ts';
import type { BodySayResult, RobotSpeaker, RobotSpeech } from '../conversation/ports.ts';
import type { IntercomSession, LiveTalk } from './nebi-intercom.ts';

/** What the robot's speaker needs: the robot's intercom, to talk through. */
export interface NebiSpeakerOptions {
  readonly intercom: Pick<IntercomSession, 'beginTalk'>;
}

/**
 * The robot's speaker, which says Beni's voice through nebi-cockpit's intercom as the voice
 * renders it, where the body says it once it is whole. Each speech cuts the pieces of its WAV into
 * the frames that the intercom takes, and hands them to a talk, which it begins once the first
 * frames are whole: the robot is asked for its speaker then, and not before, as the voice is no use
 * to it until its first sound. A voice that falls behind is filled in with silence by the talk, at
 * the pace of the audio, so that the end that the talk reckons stays where the robot plays it.
 */
export function makeNebiSpeaker(options: NebiSpeakerOptions): RobotSpeaker {
  return { start: () => startSpeech(options.intercom) };
}

function startSpeech(intercom: Pick<IntercomSession, 'beginTalk'>): RobotSpeech {
  const framer = new IntercomFramer();
  /** The robot's talk, begun with the first frames, and null before. */
  let talk: LiveTalk | null = null;
  /** Why the audio cannot be said, once it is known: the speech is then cut, and says why. */
  let refusal: string | null = null;
  let hasWritten = false;
  let isStopped = false;
  let ending: Promise<BodySayResult> | null = null;

  const refuse = (error: string): void => {
    refusal = error;
    talk?.cut();
  };
  const hand = (audio: IntercomAudio): void => {
    if (!audio.ok) {
      refuse(audio.error);
    } else if (audio.frames.length > 0) {
      talk ??= intercom.beginTalk();
      talk.push(audio.frames);
    }
  };
  const end = async (): Promise<BodySayResult> => {
    if (hasWritten && !isStopped && refusal === null) {
      hand(framer.flush());
    }
    talk?.end();
    const talked = talk === null ? null : await talk.whenOver;
    if (refusal !== null) {
      return { ok: false, error: refusal };
    }
    // A speech that was written no frame, as when it was stopped before, said all of nothing.
    return talked ?? { ok: true, completed: !isStopped };
  };

  return {
    write: (piece) => {
      if (ending === null && !isStopped && refusal === null) {
        hasWritten = true;
        hand(framer.push(piece));
      }
    },
    finish: () => {
      ending ??= end();
      return ending;
    },
    stop: async () => {
      isStopped = true;
      talk?.cut();
      await talk?.whenOver;
    },
    get firstFrameAt() {
      return talk?.firstFrameAt ?? null;
    },
  };
}
