"""Tests of the command line: the port that serve listens on when it is given none."""

import sys
import unittest
from unittest import mock

from beni_transcription import cli


class ServeCommandTest(unittest.TestCase):
    def test_listens_on_8775_by_default_off_the_ports_of_nebi_and_mcp_twake_ai(self) -> None:
        with mock.patch.object(sys, "argv", ["beni-transcription", "serve"]):
            args = cli._parse_args()

        self.assertEqual(args.port, 8775)


if __name__ == "__main__":
    unittest.main()
