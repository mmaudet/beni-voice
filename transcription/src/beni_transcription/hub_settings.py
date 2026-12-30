"""What the service asks of huggingface_hub, said without importing it.

huggingface_hub reads some of its settings from the environment once, as its constants module is
imported. So the command line sets them before it imports the engine, which imports the library, and
it needs a module for that which does not import the library, directly or not: this one.
"""

import os

# The variable that huggingface_hub reads, as its constants module is imported, for whether it may
# reach the Hub (HF_HUB_OFFLINE in huggingface_hub/constants.py at 2.7.0). With it on, the library
# sends no request: its HTTP client raises before one goes out (hf_request_event_hook in
# utils/_http.py), and it does not fetch its registry of agent harnesses (_fetch_registry in
# utils/_detect_agent.py).
#
# The engine's local_files_only=True keeps the model's files local, and no more: hf_hub_download
# builds its request headers before it looks at that, the headers' agent detection reads the
# registry from HF_HOME, and it fetches it from the Hub when that copy is missing or a day old
# (#235).
HUB_OFFLINE_VARIABLE = "HF_HUB_OFFLINE"


def set_hub_offline() -> None:
    """Writes into the environment that huggingface_hub may not reach the Hub.

    The command line alone decides, so the 1 goes in over whatever the environment holds, a 0
    included, as it does for MLX's residency refresh: a variable that the shell exports at 0 cannot
    put the Hub back. huggingface_hub reads the variable once, as its constants module is imported,
    so this must run before anything imports the library.
    """
    os.environ[HUB_OFFLINE_VARIABLE] = "1"
