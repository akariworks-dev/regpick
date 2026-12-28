"""Real terminal tests, using only Python's POSIX standard library."""

import errno
import hashlib
import json
import os
from pathlib import Path
import pty
import select
import signal
import tempfile
import termios
import time
import unittest


BINARY = os.environ.get(
    "REGPICK_NATIVE_BIN", Path(__file__).resolve().parents[2] / "target/debug/regpick"
)


class Terminal(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name) / "project"
        self.root.mkdir()

    def run_cli(self, args, script):
        """Wait for each question before sending keys. Never depend on colors."""
        pid, master = pty.fork()
        if pid == 0:
            try:
                termios.tcsetwinsize(0, (30, 120))
                os.chdir(self.root)
                os.environ.update(
                    TERM="xterm-256color",
                    CI="false",
                    REGPICK_CACHE_DIR=str(self.root.parent / "cache"),
                )
                os.execv(BINARY, [str(BINARY), *args])
            finally:
                os._exit(127)
        status = None
        transcript = b""
        offset = 0
        deadline = time.monotonic() + 10
        answers = list(script)
        try:
            while time.monotonic() < deadline:
                if select.select([master], [], [], 0.1)[0]:
                    try:
                        data = os.read(master, 16384)
                    except OSError as error:
                        if error.errno == errno.EIO:
                            break
                        raise
                    if not data:
                        break
                    transcript += data
                    if answers and answers[0][0] in transcript[offset:]:
                        _, keys = answers.pop(0)
                        offset = len(transcript)
                        os.write(master, keys)
                elif os.waitpid(pid, os.WNOHANG)[0]:
                    self.fail(f"Terminal closed unexpectedly {transcript!r}")
            else:
                self.fail(f"Timeout waiting for {answers!r} in {transcript!r}")
            _, status = os.waitpid(pid, 0)
            self.assertFalse(answers, transcript)
            self.assertTrue(os.WIFEXITED(status), transcript)
            return os.waitstatus_to_exitcode(status), transcript
        finally:
            os.close(master)
            if status is None:
                try:
                    os.kill(pid, signal.SIGKILL)
                    os.waitpid(pid, 0)
                except ProcessLookupError:
                    pass

    def test_removal_defaults_to_no_and_releases_writer(self):
        target = self.root / "file"
        target.write_bytes(b"original")
        lock = self.root / "regpick.lock.json"
        record = dict(
            name="item", source="ui", installedAt="now", registryDependencies=[],
            files=[dict(path="file", hash=hashlib.sha256(b"original").hexdigest())],
        )
        lock.write_text(json.dumps(dict(lockfileVersion=5, components=dict(item=record))))
        before = lock.read_bytes()
        for key in (b"\r", b"\x03"):
            status, log = self.run_cli(["remove", "item"], [(b"Remove the selected", key)])
            self.assertNotEqual(status, 0, log)
            self.assertIn(b"cancel", log.lower())
            self.assertEqual(lock.read_bytes(), before)
            self.assertEqual(target.read_bytes(), b"original")
            self.assertFalse((self.root / ".regpick-lock").exists())
            self.assertFalse((self.root / ".regpick-journal.json").exists())
        status, log = self.run_cli(["remove", "item"], [(b"Remove the selected", b"y\r")])
        self.assertEqual(status, 0, log)
        self.assertFalse(target.exists())

    def test_json_is_prompt_free_even_on_a_terminal(self):
        status, log = self.run_cli(["status", "--json"], [])
        self.assertEqual(status, 0, log)
        self.assertEqual(json.loads(log)["components"], [])
        self.assertNotIn(b"\x1b", log)


if __name__ == "__main__":
    unittest.main()
