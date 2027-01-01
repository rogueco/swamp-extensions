"""Exercise the secret scan's rule for public Go checksums without using the network."""
import base64
import hashlib
import http.client
import importlib.util
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "skills/setup-factory/betterleaks.py"
spec = importlib.util.spec_from_file_location("betterleaks", SCRIPT)
leaks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(leaks)


def checksum(text):
    return "h1:" + base64.b64encode(hashlib.sha256(text.encode()).digest()).decode()


# The scanner takes this library's name and checksum for an authentication key.
FLAGGED = "github.com/Example/webauthn v1.2.3 " + checksum("library")
QUIET = "github.com/example/colour v1.0.0 " + checksum("colour")
TOKEN = "npm_" + "abc7FghA9p8dzyX1WQ2eV9bk82wg7zvaAh04"
# Passes a form field along. Only a rule that guesses from the name flags it.
GUESS = "Library" + "Password: input.Library" + "Password,"


class GoChecksums(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(folder.name)
        self.settings = "\nsum.golang.org\n"
        self.database = f"1\n{FLAGGED}\n\nsigned tree"
        self.looked_up = []
        run = subprocess.run

        def fake_run(command, **options):
            if command[0] != "go":
                return run(command, **options)
            if self.settings is None:
                raise FileNotFoundError("go")
            return subprocess.CompletedProcess(command, 0, self.settings, "")

        def fake_open(url, timeout):
            self.looked_up.append(url)
            if isinstance(self.database, Exception):
                raise self.database
            return io.BytesIO(self.database.encode())

        for target, fake in [("subprocess.run", fake_run), ("urllib.request.urlopen", fake_open)]:
            patcher = patch(target, fake)
            patcher.start()
            self.addCleanup(patcher.stop)

    def scan(self, *lines, flags=leaks.FLAGS):
        return leaks.scan_text(str(leaks.locate()), "\n".join(lines).encode(), flags)

    def test_the_scanner_alone_flags_the_sample(self):
        self.assertEqual(leaks.scan(str(leaks.locate()), FLAGGED.encode()), 42)
        self.assertEqual(leaks.scan(str(leaks.locate()), QUIET.encode()), 0)

    def test_published_checksum_passes_alone_and_in_a_patch(self):
        for line in (FLAGGED, "+" + FLAGGED, " " + FLAGGED, "-" + FLAGGED, FLAGGED + "\r"):
            with self.subTest(line=line[:1]):
                self.assertEqual(self.scan("go.sum", line, "package main"), 0)

    def test_only_the_flagged_library_is_looked_up(self):
        self.assertEqual(self.scan(QUIET, FLAGGED, QUIET.replace("v1.0.0", "v1.0.1")), 0)
        self.assertEqual(self.looked_up,
                         ["https://sum.golang.org/lookup/github.com/!example/webauthn@v1.2.3"])

    def test_module_file_checksum_needs_its_own_line_in_the_database(self):
        line = FLAGGED.replace("v1.2.3 ", "v1.2.3/go.mod ")
        found = leaks.GO_SUM.fullmatch(line.encode())
        self.assertEqual((found[3], found[4]), (b"github.com/Example/webauthn", b"v1.2.3"))
        self.assertFalse(leaks.published(line, "github.com/Example/webauthn", "v1.2.3"))
        self.database += "\n" + line + "\n"
        self.assertTrue(leaks.published(line, "github.com/Example/webauthn", "v1.2.3"))

    def test_checksum_the_database_does_not_hold_stays_blocked(self):
        for database in (FLAGGED.replace("v1.2.3", "v1.2.4"), FLAGGED[:-9] + "AAAAAAAA=",
                         "prefix " + FLAGGED, FLAGGED + " suffix", ""):
            with self.subTest(database=database[-20:]):
                self.database = database
                self.assertEqual(self.scan(FLAGGED), 42)

    def test_database_that_cannot_be_read_stays_blocked(self):
        for error in (OSError("offline"), TimeoutError(), http.client.BadStatusLine("")):
            with self.subTest(error=type(error).__name__):
                self.database = error
                self.assertEqual(self.scan(FLAGGED), 42)

    def test_private_or_unknown_go_settings_stop_every_lookup(self):
        for settings in ("example.com/private\nsum.golang.org\n", "\noff\n", "\nsum.example.com\n", None):
            with self.subTest(settings=settings):
                self.settings = settings
                self.assertEqual(self.scan(FLAGGED), 42)
        self.assertEqual(self.looked_up, [])

    def test_a_secret_beside_a_published_checksum_stays_blocked(self):
        for line in (TOKEN, FLAGGED.split()[0] + " v9.9.9 " + checksum("other")):
            self.assertEqual(self.scan(FLAGGED, line), 42)

    def test_other_lines_with_a_checksum_are_never_looked_up(self):
        value = FLAGGED.split()[2]
        for line in (FLAGGED + " // indirect", "x = " + FLAGGED, "webauthn_key = " + value[3:], TOKEN):
            with self.subTest(line=line[:12]):
                self.assertEqual(self.scan(line), 42)
        self.assertEqual(self.looked_up, [])

    def test_known_formats_keeps_the_checksum_rule_and_real_formats(self):
        known = [*leaks.FLAGS, "--confidence=medium"]
        self.assertEqual(self.scan(GUESS), 42)
        self.assertEqual(self.scan(GUESS, FLAGGED, flags=known), 0)
        self.assertEqual(self.scan(GUESS, FLAGGED, TOKEN, flags=known), 42)

    def test_many_flagged_lines_stay_blocked(self):
        lines = [FLAGGED.replace("v1.2.3", f"v1.2.{n}") for n in range(21)]
        self.database = "\n".join(lines)
        self.assertEqual(self.scan(*lines), 42)
        self.assertEqual(self.looked_up, [])
        self.assertEqual(self.scan(*lines[:20]), 0)


class CommandLine(unittest.TestCase):
    def test_exit_codes(self):
        with tempfile.TemporaryDirectory() as folder:
            def run(text, *options):
                return subprocess.run([sys.executable, "-I", str(SCRIPT), "--scan", *options],
                                      cwd=folder, input=text.encode(), capture_output=True)

            self.assertEqual(run("harmless").returncode, 0)
            found = run(TOKEN)
            self.assertEqual((found.returncode, found.stdout, found.stderr), (42, b"", b""))
            self.assertEqual(run(GUESS).returncode, 42)
            self.assertEqual(run(GUESS, "--known-formats").returncode, 0)
            self.assertEqual(run(TOKEN, "--known-formats").returncode, 42)
            Path(folder, "file").touch()
            self.assertEqual(run("harmless").returncode, 2)


if __name__ == "__main__":
    unittest.main()
