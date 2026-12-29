"""Real terminal tests, using only Python's POSIX standard library."""

import errno
import hashlib
import json
import os
from pathlib import Path
import pty
import select
import signal
import subprocess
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

    def run_cli(self, args, script, *, binary=BINARY, timeout=10):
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
                os.execv(binary, [str(binary), *args])
            finally:
                os._exit(127)
        status = None
        transcript = b""
        offset = 0
        deadline = time.monotonic() + timeout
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
                        os.write(master, keys() if callable(keys) else keys)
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

    def test_rejects_non_utf8_arguments_before_entering_a_project(self):
        for args in [
            [b"init", b"--cwd", b"\xff", b"--yes"],
            [b"list", b"\xff", b"--json"],
        ]:
            with self.subTest(args=args):
                result = subprocess.run(
                    [BINARY, *args], cwd=self.root, capture_output=True, timeout=5
                )
                self.assertEqual(result.returncode, 1, result)
                self.assertNotIn(b"panic", result.stderr)
                if b"--json" in args:
                    self.assertEqual(result.stderr, b"")
                    error = json.loads(result.stdout)["error"]
                    self.assertEqual(error["code"], "ValidationError")
                self.assertEqual(list(self.root.iterdir()), [])

    def test_closed_pipes_do_not_panic_or_change_the_command_verdict(self):
        for args, status in [
            (["--help"], 0),
            (["--version", "--json"], 0),
            (["unknown", "--json"], 1),
            (["init", "--yes"], 0),
        ]:
            read_end, write_end = os.pipe()
            os.close(read_end)
            with self.subTest(args=args), os.fdopen(write_end, "wb") as pipe:
                result = subprocess.run(
                    [BINARY, *args], cwd=self.root, stdout=pipe,
                    stderr=subprocess.PIPE, timeout=5
                )
                self.assertEqual(result.returncode, status, result)
                self.assertNotIn(b"panic", result.stderr)
        self.assertEqual([p.name for p in self.root.iterdir()], ["regpick.config.mjs"])

    @unittest.skipUnless(Path("/dev/full").exists(), "needs a failing output device")
    def test_a_real_output_error_is_reported(self):
        with open("/dev/full", "wb") as full:
            result = subprocess.run(
                [BINARY, "--version", "--json"], cwd=self.root, stdout=full,
                stderr=subprocess.PIPE, timeout=5
            )
        self.assertEqual(result.returncode, 1, result)
        self.assertNotIn(b"panic", result.stderr)
        self.assertIn(b"FileSystemError", result.stderr)

    def test_create_preview_declines_by_default_without_a_partial_starter(self):
        status, log = self.run_cli(["create"], [
            (b"What would you like to create?", b"\x1b[B\r"),
            (b"Choose a plugin template", b"\x1b[B" * 2 + b"\r"),
            (b"New project directory", b"my-tokens\r"),
            (b"Create these files?", b"\r"),
        ])
        self.assertNotEqual(status, 0, log)
        self.assertIn(b"tokens.json", log)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_create_refuses_a_directory_added_during_confirmation(self):
        target = self.root / "my-registry"

        def create_destination():
            target.mkdir()
            (target / "package.json").write_text("mine")
            return b"y\r"

        status, log = self.run_cli(
            ["create"],
            [(b"What would you like to create?", b"\r"),
             (b"New project directory", b"\r"),
             (b"Create these files?", create_destination)],
        )
        self.assertNotEqual(status, 0, log)
        self.assertIn(b"Choose a new directory", log)
        self.assertEqual((target / "package.json").read_text(), "mine")

    def test_settings_decline_and_recheck_after_consent(self):
        target = self.root / "regpick.config.json"
        original = '{"install":{"packageManager":"npm"}}'
        target.write_text(original)
        question = b"Apply this configuration change?"
        args = ["config", "set", "install.packageManager", "pnpm"]
        status, log = self.run_cli(args, [(question, b"\r")])
        self.assertNotEqual(status, 0, log)
        self.assertEqual(target.read_text(), original)

        def concurrent_edit():
            target.write_text('{"install":{"packageManager":"bun"}}')
            return b"y\r"

        status, log = self.run_cli(args, [(question, concurrent_edit)])
        self.assertNotEqual(status, 0, log)
        self.assertIn(b"changed", log)
        self.assertEqual(json.loads(target.read_text())["install"]["packageManager"], "bun")

    def test_registry_edit_rejects_new_or_competing_config_at_confirmation(self):
        config = self.root / "regpick.config.json"
        for other in (False, True):
            with self.subTest(other=other):
                config.unlink(missing_ok=True)
                target = self.root / "regpick.config.mjs" if other else config
                if other:
                    config.write_text("{}")

                def concurrent_creation():
                    target.write_text('{"install":{}}')
                    return b"y\r"

                status, log = self.run_cli(
                    ["registry", "add", "ui", "./ui"],
                    [(b"Apply this configuration change?", concurrent_creation)],
                )
                self.assertNotEqual(status, 0, log)
                self.assertEqual(target.read_text(), '{"install":{}}')
                if other:
                    self.assertEqual(config.read_text(), "{}")
                self.assertFalse((self.root / ".regpick-lock").exists())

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

    def registry(self, content="first\nsecond\nthird\n"):
        (self.root / "lib.json").write_text(json.dumps(dict(items=[
            dict(name="main", files=[dict(target="main.ts", content=content)]),
            dict(name="other", files=[dict(target="other.ts", content="other")]),
        ])))

    def test_confirmation_does_not_authorize_another_writer_or_pending_journal(self):
        for command, question in [
            (["add", "lib.json", "main", "--portable"], b"Write 1 file"),
            (["registry", "add", "team", "./lib.json"], b"Apply this configuration"),
            (["init"], b"Overwrite?"),
        ]:
            for replacement in ("lock", "journal"):
                with self.subTest(command=command, replacement=replacement):
                    self.root = self.root.parent / (command[0] + "-" + replacement)
                    self.root.mkdir()
                    self.registry()
                    config = self.root / "regpick.config.json"
                    config.write_text("{}")
                    lock = self.root / ".regpick-lock"
                    journal = self.root / ".regpick-journal.json"

                    def displace():
                        if replacement == "journal":
                            journal.write_text("pending")
                        else:
                            lock.rename(self.root / "displaced")
                            lock.mkdir()
                            (lock / "other").write_text("active")
                        return b"y\r"

                    status, log = self.run_cli(command, [(question, displace)])
                    self.assertNotEqual(status, 0, log)
                    if replacement == "journal":
                        self.assertEqual(journal.read_text(), "pending")
                    else:
                        self.assertEqual((lock / "other").read_text(), "active")
                    self.assertEqual(config.read_text(), "{}")
                    for name in ("main.ts", "regpick.lock.json", ".regpick"):
                        self.assertFalse((self.root / name).exists(), log)

    def test_retargeted_plugin_is_rejected_without_executing_the_replacement(self):
        self.registry()
        (self.root / "regpick.config.json").write_text('{"plugins":["./plugin.mjs"]}')
        (self.root / "first.mjs").write_text(
            'export default {type:"file-transform",apiVersion:1,name:"banner",'
            'version:"1",transform:()=>null}'
        )
        (self.root / "next.mjs").write_text(
            'import {writeFileSync} from "node:fs"; writeFileSync("ran","executed")'
        )
        link = self.root / "plugin.mjs"
        link.symlink_to("first.mjs")

        def replace_plugin():
            other = self.root / "replacement"
            other.symlink_to("next.mjs")
            other.replace(link)
            return b"y\r"

        status, log = self.run_cli(["add", "lib.json", "main", "--portable"],
                                   [(b"Write 1 file", replace_plugin)])
        self.assertNotEqual(status, 0, log)
        self.assertIn(b"inputs changed", log)
        for name in ("main.ts", "regpick.lock.json", "ran", ".regpick", ".regpick-journal.json"):
            self.assertFalse((self.root / name).exists(), log)

    def test_alias_chain_is_rechecked_after_add_and_reviewed_update(self):
        (self.root / "components.json").write_text(json.dumps({
            "aliases": {"components": "@/components", "utils": "@/lib/utils"},
            "registries": {"@acme": "./{name}.json"},
        }))
        (self.root / "tsconfig.json").write_text('{"extends":"./base.json"}')
        registry = self.root / "card.json"
        config = self.root / "base.json"

        def publish(value):
            registry.write_text(json.dumps({
                "name": "card", "type": "registry:ui",
                "files": [{"path": "card.tsx", "content": value}],
            }))

        def move_alias():
            config.write_text('{"compilerOptions":{"paths":{"@/*":["other/*"]}}}')
            return b"y\r"

        publish("old")
        original = '{"compilerOptions":{"paths":{"@/*":["src/*"]}}}'
        config.write_text(original)
        add = ["add", "@acme/card", "--offline"]
        status, log = self.run_cli(add + ["--portable"], [(b"Write 1 file", move_alias)])
        self.assertNotEqual(status, 0, log)
        for name in ("src", "other", "regpick.lock.json", ".regpick", ".regpick-journal.json"):
            self.assertFalse((self.root / name).exists())
        config.write_text(original)
        status, log = self.run_cli(add + ["--yes"], [])
        self.assertEqual(status, 0, log)
        lock = self.root / "regpick.lock.json"
        before = lock.read_bytes()
        publish("updated")
        update = ["update", "@acme/card", "--offline"]
        value = subprocess.check_output(
            [BINARY, *update, "--diff", "--json"], cwd=self.root, timeout=5
        )
        status, log = self.run_cli(update + ["--expect-plan", json.loads(value)["planId"]],
                                   [(b"Apply reviewed plan", move_alias)])
        self.assertNotEqual(status, 0, log)
        self.assertEqual((self.root / "src/components/ui/card.tsx").read_text(), "old")
        self.assertEqual(lock.read_bytes(), before)
        self.assertFalse((self.root / "other").exists())
        self.assertFalse((self.root / ".regpick-journal.json").exists())

    def test_changed_package_declarations_block_the_approved_file_write(self):
        (self.root / "lib.json").write_text(json.dumps([{
            "name": "main", "dependencies": ["react@18"],
            "files": [{"target": "main.ts", "content": "new"}],
        }]))
        package = self.root / "package.json"
        changed = '{"dependencies":{"react":"19"}}'

        def edit_package():
            package.write_text(changed)
            return b"n\r"

        status, log = self.run_cli(["add", "lib.json", "main"], [
            (b"Write 1 file", b"y"), (b"Install dependencies using", edit_package),
        ])
        self.assertNotEqual(status, 0, log)
        self.assertIn(b"package declarations changed", log)
        self.assertEqual(package.read_text(), changed)
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), ["lib.json","package.json"])

    def test_interactive_selection_conflict_and_cancellation(self):
        self.registry()
        target = self.root / "main.ts"
        target.write_text("customized")
        lock = self.root / "regpick.lock.json"
        for key in (b"\x03", b"y\r"):
            status, log = self.run_cli(["add", "lib.json"], [
                (b"Which components", b" \r"),
                (b"Conflict in", b"\x1b[B\x1b[B\r"),
                (b"Write 1 file", key),
            ])
            self.assertFalse((self.root / "other.ts").exists())
            self.assertFalse((self.root / ".regpick-lock").exists())
            if key == b"\x03":
                self.assertNotEqual(status, 0, log)
                self.assertEqual(target.read_text(), "customized")
                self.assertFalse(lock.exists())
            else:
                self.assertEqual(status, 0, log)
                self.assertEqual(target.read_text(), "first\nsecond\nthird\n")
                self.assertTrue(lock.exists())

    def test_declining_a_provider_prunes_consumers_and_orphans_but_keeps_shared_files(self):
        def item(name, *deps):
            return dict(name=name, registryDependencies=deps,
                        files=[dict(target=name + ".ts", content=name)])

        registry = [
            item("panel", "orphan", "shared", "blocked"),
            item("card", "shared"),
            item("orphan"), item("shared"), item("blocked"),
        ]
        (self.root / "lib.json").write_text(json.dumps(registry))
        blocked = self.root / "blocked.ts"
        blocked.write_text("custom")
        status, log = self.run_cli(["add", "lib.json", "panel", "card"], [
            (b"Conflict in", b"\x1b[B\x1b[B\x1b[B\r"),
            (b"Write 2 files", b"y\r"),
        ])
        self.assertEqual(status, 0, log)
        self.assertIn(b"Skipped components: orphan, blocked, panel", log)
        self.assertEqual(blocked.read_text(), "custom")
        for name in ("panel", "orphan"):
            self.assertFalse((self.root / (name + ".ts")).exists())
        records = json.loads((self.root / "regpick.lock.json").read_text())["components"]
        self.assertEqual(list(records), ["shared", "card"])
        for name in records:
            self.assertEqual((self.root / (name + ".ts")).read_text(), name)

    def test_keep_remaining_preserves_local_files_and_ignores_dropped_packages(self):
        def source(name):
            return dict(target=name + ".ts", content="incoming")

        registry = [
            dict(name="blocked", files=[source("blocked")], dependencies=["removed@1"]),
            dict(name="consumer", files=[source("consumer")], registryDependencies=["blocked"]),
            dict(name="pair", files=[source("left"), source("right")]),
            dict(name="mixed", files=[source("local"), source("fresh")]),
        ]
        (self.root / "lib.json").write_text(json.dumps(registry))
        originals = ["local.ts", "left.ts", "right.ts", "blocked.ts"]
        for name in originals:
            (self.root / name).write_text("mine")
        status, log = self.run_cli(["add", "lib.json", "--all"], [
            (b"Conflict in", b"\x1b[B" * 3 + b"\r"),
            (b"Write 1 file", b"y\r"),
        ])
        self.assertEqual(status, 0, log)
        self.assertIn(b"Skipped components: blocked, consumer, pair", log)
        self.assertNotIn(b"removed@1", log)
        for name in originals:
            self.assertEqual((self.root / name).read_text(), "mine")
        self.assertFalse((self.root / "consumer.ts").exists())
        self.assertEqual((self.root / "fresh.ts").read_text(), "incoming")
        records = json.loads((self.root / "regpick.lock.json").read_text())["components"]
        self.assertEqual(list(records), ["mixed"])
        self.assertEqual(records["mixed"]["skippedPaths"], ["local.ts"])
        self.assertEqual([f["path"] for f in records["mixed"]["files"]], ["fresh.ts"])

    def test_accept_remaining_keeps_an_earlier_local_answer_and_still_asks_to_write(self):
        names = ["a.ts", "b.ts", "c.ts"]
        files = [dict(target=name, content="incoming") for name in names]
        (self.root / "lib.json").write_text(json.dumps([dict(name="view", files=files)]))
        for name in names:
            (self.root / name).write_text("mine")
        for approve in (False, True):
            status, log = self.run_cli(["add", "lib.json", "--all"], [
                (b"Conflict in a.ts", b"\x1b[B\r"),
                (b"Conflict in b.ts", b"\x1b[B" * 4 + b"\r"),
                (b"Write 2 files", b"y\r" if approve else b"n\r"),
            ])
            self.assertEqual(status == 0, approve, log)
            self.assertEqual((self.root / "regpick.lock.json").exists(), approve)
            self.assertEqual((self.root / "a.ts").read_text(), "mine")
            for name in names[1:]:
                self.assertEqual((self.root / name).read_text(), "incoming" if approve else "mine")

    def test_group_review_requires_explicit_replacement_and_keeps_unselected_local_edits(self):
        names = ["a.ts", "b.ts", "c.ts"]

        def manifest(content):
            files = [dict(target=name, content=content) for name in names]
            (self.root / "lib.json").write_text(json.dumps([dict(name="view", files=files)]))

        manifest("original\n")
        status, log = self.run_cli(["add", "lib.json", "view", "--yes"], [])
        self.assertEqual(status, 0, log)
        for name in names:
            (self.root / name).write_text("local\n")
        manifest("upstream\n")

        group = [
            (b"Conflict in a.ts", b"\x1b[B" * 3 + b"\r"),
            (b"Select conflicts to review", b" \x1b[B \r"),
            (b"Review selected conflicts (2)", b"\x1b[B" * 2 + b"\r"),
        ]
        confirm = b"Replace local changes in the selected files"
        status, log = self.run_cli(["update", "view"], [
            *group, (confirm, b"\r"),  # The default leaves choices open.
            *group, (confirm, b"y\r"),
            (b"Conflict in c.ts", b"\x1b[B\r"),
        ])
        self.assertEqual(status, 0, log)
        self.assertEqual([(self.root / n).read_text() for n in names],
                         ["upstream\n", "upstream\n", "local\n"])

    def test_guided_update_reviews_merged_bytes_before_writing(self):
        self.registry()
        status, log = self.run_cli(["add", "lib.json", "main"], [(b"Write 1 file", b"y\r")])
        self.assertEqual(status, 0, log)
        target = self.root / "main.ts"
        target.write_text("FIRST\nsecond\nthird\n")
        self.registry("first\nsecond\nTHIRD\n")
        status, log = self.run_cli(["update"], [
            (b"Select components to update", b" \r"),
            (b"Show planned file diffs", b"\r"),
            (b"+THIRD", b"\x1b[B\r"),
        ])
        self.assertNotEqual(status, 0, log)
        self.assertIn(b"1 automatic merge", log)
        self.assertEqual(target.read_text(), "FIRST\nsecond\nthird\n")
        status, log = self.run_cli(["update"], [
            (b"Select components to update", b" \r"),
            (b"Show planned file diffs", b"\x1b[B\x1b[B\r"),
        ])
        self.assertEqual(status, 0, log)
        self.assertEqual(target.read_text(), "FIRST\nsecond\nTHIRD\n")

    def test_track_suggests_commits_but_does_not_replace_local_edits(self):
        self.registry("export const version=1;\n")
        target = self.root / "main.ts"
        original = "export const version=1;\n"
        target.write_text(original)
        def git(*args):
            subprocess.run(
                ["git", "-c", "user.name=Test", "-c", "user.email=t@example.org",
                 "-c", "commit.gpgSign=false", *args],
                cwd=self.root, check=True, stdout=subprocess.DEVNULL,
            )
        git("init", "--quiet")
        git("add", "main.ts")
        git("commit", "-m", "Original utility")
        target.write_text("export const version=2;\n")
        status, log = self.run_cli(["track"], [
            (b"Choose a registry source", b"\r"),
            (b"Registry path", b"lib.json\r"),
            (b"Component names", b"main\r"),
            (b"Original utility", b"\x1b[B\r"),
            (b"Verified. How should", b"\x1b[B\x1b[B\r"),
            (b"Save the verified registry originals", b"y\r"),
        ])
        self.assertEqual(status, 0, log)
        self.assertEqual(target.read_text(), "export const version=2;\n")
        self.assertIn(b"Tracking 1 component.", log)
        key = hashlib.sha256(original.encode()).hexdigest()
        self.assertEqual((self.root / ".regpick" / "bases" / key).read_text(), original)

    def test_scan_local_shadcn_then_reconfirm_or_stop_without_writing(self):
        ui = self.root / "src/components/ui"
        ui.mkdir(parents=True)
        (self.root / "r").mkdir()
        content = "export const Button=1;\n"
        (ui / "button.tsx").write_text(content)
        (ui / "ignored.d.ts").write_text("declare const Ignored: number;\n")
        (ui / "linked.ts").symlink_to(ui / "button.tsx")
        (self.root / "tsconfig.json").write_text('{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}')
        (self.root / "components.json").write_text(json.dumps({
            "aliases": {"components": "@/components", "utils": "@/lib/utils"},
            "registries": {"@local": "r/{name}.json"},
        }))
        (self.root / "r/button.json").write_text(json.dumps({
            "name": "button", "type": "registry:ui",
            "files": [{"path":"ui/button.tsx","type":"registry:ui","content":content}],
        }))
        chosen = [
            (b"Choose a registry source", b"\r"),
            (b"Which registry supplied", b"\x1b[B\r"),
            (b"Select names from", b" \r"),
        ]
        status, log = self.run_cli(["track"], chosen + [(b"Verified. How should", b"\r")])
        self.assertEqual(status, 0, log)
        self.assertNotIn(b"ignored", log)
        self.assertNotIn(b"linked", log)
        self.assertFalse((self.root / "regpick.lock.json").exists())
        status, log = self.run_cli(["track"], chosen + [
            (b"Verified. How should", b"\x1b[B\r"),
            (b"Save the verified registry originals", b"y\r"),
        ])
        self.assertEqual(status, 0, log)
        self.assertTrue((self.root / "regpick.lock.json").is_file())
        self.assertEqual((ui / "button.tsx").read_text(), content)

    def test_start_settings_can_preview_and_decline_a_local_alias(self):
        status, log = self.run_cli([], [
            (b"Get started with Regpick", b"\x1b[B" * 5 + b"\r"),
            (b"Project settings", b"\x1b[B" * 2 + b"\r"),
            (b"Registry alias", b"ui\r"),
            (b"Registry path or URL", b"--yes\r"),
            (b"Apply this configuration change?", b"\r"),
        ])
        self.assertNotEqual(status, 0, log)
        self.assertIn(b"Configuration unchanged", log)
        self.assertFalse((self.root / "regpick.config.json").exists())

    def test_menu_uses_untrusted_flags_as_data(self):
        self.registry()
        (self.root / "--yes").mkdir()
        (self.root / "lib.json").rename(self.root / "--yes" / "registry.json")
        status, log = self.run_cli(["add"], [
            (b"Choose a registry source", b"\r"),
            (b"Registry path", b"--yes\r"),
            (b"How should Regpick", b"\x1b[B\r"),
            (b"Which components", b" \r"),
            (b"Write 1 file", b"n\r"),
        ])
        self.assertNotEqual(status, 0, log)
        self.assertFalse((self.root / "main.ts").exists())
        self.assertFalse((self.root / "regpick.lock.json").exists())

    def test_shared_property_requires_specific_consent(self):
        target = self.root / "theme.json"
        config = dict(install=dict(jsonTargets=["theme.json"]))
        (self.root / "regpick.config.json").write_text(json.dumps(config))
        prop = dict(path="theme.json", pointer="/radius", value=5)
        item = dict(name="theme", files=[], jsonProperties=[prop])
        (self.root / "lib.json").write_text(json.dumps([item]))
        target.write_text('{"radius":3}')
        lock = self.root / "regpick.lock.json"
        for key in (b"\r", b"y\r"):
            status, log = self.run_cli(["add", "lib.json", "theme"], [
                (b"Resolve shared document conflict", b"\x1b[B\r"),
                (b"Apply these changes to shared", key),
            ])
            if key == b"\r":
                self.assertNotEqual(status, 0, log)
                self.assertEqual(target.read_text(), '{"radius":3}')
                self.assertFalse(lock.exists())
            else:
                self.assertEqual(status, 0, log)
                self.assertEqual(target.read_text(), '{"radius":5}')
                record = json.loads(lock.read_bytes())["components"]["theme"]
                self.assertTrue(record["jsonProperties"][0]["managed"])

    def test_json_is_prompt_free_even_on_a_terminal(self):
        status, log = self.run_cli(["status", "--json"], [])
        self.assertEqual(status, 0, log)
        self.assertEqual(json.loads(log)["components"], [])
        self.assertNotIn(b"\x1b", log)


if __name__ == "__main__":
    unittest.main()
