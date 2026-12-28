"""Trains the Hé Beni wake word model on this Mac, from synthetic voices only."""

import os

# ONNX Runtime's telemetry sends events to Microsoft. Nothing that this recipe runs should send
# them, and in beni-voice's Node processes its uploader crashed a process once (#206). The recipe
# switches it off too (#211), whatever the environment held, `0` included.
#
# The switch is here, and not in `prepare_environment` of cli.py, because this file runs before any
# module of the package, so before onnxruntime loads, on every way to start the recipe: the command,
# whatever the order of the imports in `run()`; the training process, which can be started alone
# (train_stage); the workers that `multiprocessing` spawns; and the tests, which import the modules
# without calling `prepare_environment`.
#
# The two other places that switch telemetry off are `prepare_environment` in cli.py and
# `trainer_environment` in train_stage.py, which both set Hugging Face Hub's
# `HF_HUB_DISABLE_TELEMETRY`.
os.environ["ORT_DISABLE_TELEMETRY"] = "1"
