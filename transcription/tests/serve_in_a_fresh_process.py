"""One run of `beni-transcription serve` with the Mac and the model faked, which tells what
huggingface_hub read.

ServeInAFreshProcessTest, in test_cli.py, starts this script as a process of its own. The tests'
own process imported huggingface_hub long ago, and the library reads HF_HUB_OFFLINE once, as its
constants module is imported, so no test in that process can tell what a run of serve leaves it.
Here the import of the engine that serve makes is the library's first, as in the service. Once
serve has imported the engine and the server, the loading is faked as the tests of the command line
fake it (fake_loading.py), and the server's serve is a stand-in: nothing loads, nothing listens.
The test gives the process an empty Hugging Face home and model cache, so that if the fakes did not
go in, serve would end at once on the model that it does not find, and not load it and listen.

It prints one line of JSON: what huggingface_hub.constants.HF_HUB_OFFLINE held each time that the
model's loader was called, which was once.
"""

import builtins
import contextlib
import json
import shutil
import sys
from types import ModuleType
from typing import Any
from unittest import mock

from beni_transcription import cli


def main() -> None:
    # A library that was imported before serve ran would make this run tell nothing about serve.
    if "huggingface_hub" in sys.modules:
        sys.exit("huggingface_hub was imported before serve ran")

    held_as_the_model_loads: list[bool] = []
    real_import = builtins.__import__
    faked = False

    def read_the_library_as_the_model_loads(*_arguments: Any, **_keywords: Any) -> Any:
        from huggingface_hub import constants

        held_as_the_model_loads.append(constants.HF_HUB_OFFLINE)
        return mock.DEFAULT

    with contextlib.ExitStack() as stack:

        def import_and_fake_once_the_server_is_in(
            name: str, *args: Any, **kwargs: Any
        ) -> ModuleType:
            nonlocal faked
            module = real_import(name, *args, **kwargs)
            # serve imports the engine, then the server, and only then loads the model.
            if name == "beni_transcription.server" and not faked:
                faked = True
                from fake_loading import faked_loading

                manager = stack.enter_context(faked_loading())
                manager.from_pretrained.side_effect = read_the_library_as_the_model_loads
                stack.enter_context(mock.patch.object(sys.modules[name], "serve"))
            return module

        stack.enter_context(
            mock.patch.object(builtins, "__import__", import_and_fake_once_the_server_is_in)
        )
        stack.enter_context(mock.patch.object(shutil, "which", return_value="/usr/bin/ffmpeg"))
        stack.enter_context(mock.patch.object(sys, "argv", ["beni-transcription", "serve"]))
        cli.main()

    print(json.dumps(held_as_the_model_loads))


if __name__ == "__main__":
    main()
