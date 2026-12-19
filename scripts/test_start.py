"""Launcher regression tests. Run with python -m unittest discover -s scripts."""
import contextlib
import io
import os
import signal
import socket
import unittest
from unittest.mock import Mock, patch

import start


class LaunchTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {}, clear=True))
        self.errors = self.enterContext(contextlib.redirect_stderr(io.StringIO()))
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))

    def test_defaults_and_precedence(self):
        self.assertEqual([a.url for a in start.configuration([])],
                         ["http://127.0.0.1:8000", "http://127.0.0.1:5173"])
        os.environ.update(STT_BACKEND_HOST="localhost", STT_BACKEND_PORT="8123",
                          STT_FRONTEND_HOST="::1", STT_FRONTEND_PORT="3001")
        backend, frontend = start.configuration(["--frontend-port", "3000"])
        self.assertEqual(backend.url, "http://127.0.0.1:8123")
        self.assertEqual(frontend.url, "http://[::1]:3000")

    def test_only_loopback_bindings(self):
        for service in ("backend", "frontend"):
            for host in ("0.0.0.0", "::", "192.0.2.1", "2001:db8::1"):
                with self.subTest(service=service, host=host), self.assertRaises(SystemExit):
                    start.configuration([f"--{service}-host", host])

    def test_invalid_arguments(self):
        for value in ("", "-1", "0", "65536", "5173", "2.5", "abc"):
            with self.subTest(port=value), self.assertRaises(SystemExit):
                start.configuration(["--backend-port=" + value])
        for value in ("http://localhost", "example.com/path", "224.0.0.1", "", "::1%bad"):
            with self.subTest(host=value), self.assertRaises(SystemExit):
                start.configuration(["--frontend-host=" + value])

    def test_occupied_port_keeps_listener_alive(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            with self.assertRaisesRegex(RuntimeError, "Frontend cannot bind"):
                start.check_port("Frontend", start.Address(*listener.getsockname()))
            with socket.create_connection(listener.getsockname(), timeout=1):
                listener.accept()[0].close()

    def test_missing_environment(self):
        with patch.object(start, "PYTHON") as python:
            python.is_file.return_value = False
            with self.assertRaisesRegex(RuntimeError, "setup"):
                start.check_installation()

    def test_readiness_rejects_other_pages_and_failure_responses(self):
        with patch.object(start.http.client, "HTTPConnection") as http:
            response = http.return_value.getresponse.return_value
            address = start.Address("127.0.0.1", 8000)
            response.status = 200
            response.read.return_value = b"<html>different app</html>"
            self.assertFalse(start.ready(address, "/"))
            self.assertFalse(start.ready(address, "/health"))
            response.read.return_value = b'{"status":"ok"}'
            self.assertTrue(start.ready(address, "/api/health"))
            response.status = 503
            self.assertFalse(start.ready(address, "/api/health"))

    def test_unexpected_exit_of_either_service(self):
        for name in ("Backend", "Frontend"):
            child = Mock(returncode=1)
            child.poll.return_value = 1
            with self.assertRaisesRegex(RuntimeError, name):
                start.monitor({name: child})

    def test_unix_shutdown_targets_only_owned_groups(self):
        self.enterContext(patch.object(start, "WINDOWS", False))
        self.enterContext(patch.object(signal, "SIGKILL", 9, create=True))
        killpg = self.enterContext(patch.object(os, "killpg", create=True))
        children = {"Backend": Mock(pid=101), "Frontend": Mock(pid=102)}
        start.shutdown(children)
        self.assertEqual([call.args for call in killpg.call_args_list], [
            (102, signal.SIGTERM), (101, signal.SIGTERM),
            (101, signal.SIGKILL), (102, signal.SIGKILL),
        ])

    def simulate(self, events):
        self.enterContext(patch.object(start, "configuration", return_value=start.configuration([])))
        for name in ("check_port", "check_installation", "windows_job"):
            self.enterContext(patch.object(start, name))
        self.enterContext(patch.object(start.signal, "signal"))
        spawn = self.enterContext(patch.object(start.subprocess, "Popen"))
        self.enterContext(patch.object(start, "monitor", side_effect=events))
        stop = self.enterContext(patch.object(start, "shutdown"))
        return spawn, stop

    def test_failed_startup_cleans_only_started_children(self):
        for events, names in (([RuntimeError()], ["Backend"]),
                              ([None, RuntimeError()], ["Backend", "Frontend"])):
            with self.subTest(names=names):
                spawn, stop = self.simulate(events)
                with self.assertRaises(RuntimeError):
                    start.main()
                self.assertEqual(spawn.call_count, len(names))
                self.assertEqual(list(stop.call_args.args[0]), names)

    def test_interrupt_and_backend_environment(self):
        os.environ.update(GEMINI_API_KEY="test-only", STT_DEVICE="cpu", UVICORN_RELOAD="true")
        spawn, stop = self.simulate([None, None, KeyboardInterrupt()])
        start.main()
        backend, frontend = spawn.call_args_list
        self.assertEqual(backend.kwargs["env"]["GEMINI_API_KEY"], "test-only")
        self.assertEqual(backend.kwargs["env"]["STT_DEVICE"], "cpu")
        self.assertNotIn("UVICORN_RELOAD", backend.kwargs["env"])
        self.assertNotIn("GEMINI_API_KEY", frontend.kwargs["env"])
        self.assertEqual(frontend.kwargs["env"]["STT_PROXY_TARGET"], "http://127.0.0.1:8000")
        self.assertEqual(list(stop.call_args.args[0]), ["Backend", "Frontend"])
