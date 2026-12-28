"""Trains the Hé Beni wake word model on this Mac, from synthetic voices only."""

import os

# ONNX Runtime's telemetry sends events to Microsoft. Nothing that this recipe runs should send
# them, and in beni-voice's Node processes the uploader crashed a process once (#206). So it is
# switched off here, whatever the environment held, `0` included, before any module of the package
# loads the runtime, and so in every process of the recipe.
os.environ["ORT_DISABLE_TELEMETRY"] = "1"
