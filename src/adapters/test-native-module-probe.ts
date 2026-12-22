import { writeSync } from 'node:fs';

// What a test gives Node with `--import`, to see what a program holds when it first asks for a
// native module, which onnxruntime-node does as it loads, for its binding to onnxruntime. At that
// request, the probe says on stdout, as one line of JSON, which module was asked for and what
// ORT_DISABLE_TELEMETRY holds, and ends the process with 0, before the module loads: onnxruntime
// itself never starts in the test, so that nothing that a program does, or fails to do, can start
// its telemetry there. The probe stops a program only where it asks for a native module: one that
// never does is not stopped, and the test that runs it has to keep it harmless.

process.dlopen = (_module: object, file: string): never => {
  const seen = { file, telemetrySwitch: process.env.ORT_DISABLE_TELEMETRY ?? null };
  writeSync(process.stdout.fd, `${JSON.stringify(seen)}\n`);
  process.exit(0);
};
