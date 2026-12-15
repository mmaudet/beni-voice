import { ensureModel, SILERO_MODEL, SILERO_MODEL_PATH } from './adapters/silero-model.ts';

/** Fetches the voice detection model into models/, as `npm run vad-model` asks. */
async function main(): Promise<number> {
  const fetched = await ensureModel(SILERO_MODEL, SILERO_MODEL_PATH, new AbortController().signal);
  if (!fetched.ok) {
    process.stderr.write(`The voice detection model could not be fetched: ${fetched.error}\n`);
    return 1;
  }
  process.stdout.write(
    fetched.downloaded
      ? `Fetched the voice detection model to ${SILERO_MODEL_PATH}; its SHA-256 is the pinned one.\n`
      : `The voice detection model is at ${SILERO_MODEL_PATH} already, with the pinned SHA-256.\n`,
  );
  return 0;
}

process.exit(await main());
