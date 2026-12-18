import contextlib
import io
import subprocess
import unittest
from unittest.mock import patch

import setup


class PipRetryTests(unittest.TestCase):
    def run_install(self, results):
        with patch.object(setup.subprocess, "run", side_effect=results) as run:
            with contextlib.redirect_stdout(io.StringIO()):
                setup.pip_install("Dependencies", "python", "-m", "pip", "install",
                                  "--require-hashes", "-r", "requirements.txt")
        return run

    def test_hash_failure_retries_once_without_cache(self):
        run = self.run_install([
            subprocess.CompletedProcess([], 1, "THESE PACKAGES DO NOT MATCH THE HASHES"),
            subprocess.CompletedProcess([], 0, "installed"),
        ])
        first, retry = [call.args[0] for call in run.call_args_list]
        self.assertEqual(retry, first + ["--no-cache-dir"])
        self.assertIn("--require-hashes", retry)

    def test_other_failures_do_not_retry(self):
        with patch.object(setup.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, "network error")) as run:
            with contextlib.redirect_stdout(io.StringIO()), self.assertRaisesRegex(RuntimeError, "Dependencies failed"):
                setup.pip_install("Dependencies", "pip", "install")
        self.assertEqual(run.call_count, 1)

    def test_second_failure_stops(self):
        with patch.object(setup.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, "THESE PACKAGES DO NOT MATCH THE HASHES")) as run:
            with contextlib.redirect_stdout(io.StringIO()), self.assertRaisesRegex(RuntimeError, "after retrying"):
                setup.pip_install("Dependencies", "pip", "install")
        self.assertEqual(run.call_count, 2)

    def test_success_does_not_retry(self):
        run = self.run_install([subprocess.CompletedProcess([], 0, "installed")])
        self.assertEqual(run.call_count, 1)
