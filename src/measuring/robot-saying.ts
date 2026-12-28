import type { BodyCommandResult } from '../conversation/ports.ts';

// What the measurements that have Beni say something through the robot have in common: how what is
// said is cut. How it is said is each one's own (cue.ts, answer-output.ts), and so is the take that
// the cue reads.

/** The robot's body, as far as the measurements cut what it says: its speech is cancelled. */
export interface SpeechCancel {
  cancelSpeech(): Promise<BodyCommandResult>;
}

/**
 * Makes the cut of what the robot's body is saying: it has the body cancel its speech, and hands
 * nothing back to wait for. As the conversation does it, a failure to cancel is no matter, even from
 * a body that throws: the try is over anyway.
 */
export function makeSpeechCut(body: SpeechCancel): () => void {
  return () => {
    void cancelSpeech(body);
  };
}

async function cancelSpeech(body: SpeechCancel): Promise<void> {
  try {
    await body.cancelSpeech();
  } catch {
    // Nothing to tell the operator.
  }
}
