// Switches off onnxruntime's telemetry in this process, whatever the environment held, as a side
// effect of being imported. Every module that loads onnxruntime, directly with `onnxruntime-node` or
// through `@livekit/wakeword`, imports it before the library, so that every process that loads a
// model has it done: the command, the measuring tool, and the tests that load a model in a process
// of their own.
//
// In onnxruntime 1.31.1, the first `OneDsTelemetry` that is built calls `Initialize`, which reads
// ORT_DISABLE_TELEMETRY once (`IsTelemetryDisabledByEnvironment`, in
// `core/platform/telemetry_environment.h`) and, when it is `1`, `true`, `yes`, `on` or `y`, latches
// the opt-out: it creates no uploader, emits no event and keeps no device id (`telemetry_1ds.cc`).
// When that first telemetry is built, as the native module loads or at the first session, is not
// known, so the variable is set before the module is asked for. The static imports of a module are
// evaluated before its body, so a body that assigns it is too late: the assignment is in this
// module, which comes first.

process.env.ORT_DISABLE_TELEMETRY = '1';
