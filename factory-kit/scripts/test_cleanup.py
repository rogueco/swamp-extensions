"""Exercise resource cleanup without creating a simulator or running TLC."""
import contextlib
import fcntl
import importlib.util
import io
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
import uuid


KIT = Path(__file__).resolve().parents[1]
BUDGET = KIT / "skills/formal-model/budget.py"
spec = importlib.util.spec_from_file_location("simulator", KIT / "skills/converge-loop/simulator.py")
simulator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(simulator)


sys.path.insert(0, str(KIT / "skills/converge-loop"))
import ios
import ios_build


def killed(test, action):
    """Run `action` in a copy of this process, which it has to kill."""
    child = os.fork()
    if not child:
        try:
            action()
        finally:
            os._exit(1)
    test.assertEqual(os.waitpid(child, 0)[1], signal.SIGKILL)


def kill(*_args, **_options):
    os.kill(os.getpid(), signal.SIGKILL)


class IOS(unittest.TestCase):
    def test_nested_selection_and_full_repeats_with_phase_times(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            suite = "ParentTests/ChildTests"
            commands = []
            def output(cmd, **kwargs):
                if cmd[0] == "git":
                    return "a" * 40 if cmd[1] == "rev-parse" else b""
                if cmd[0] == "xcodebuild":
                    return "version"
                if cmd[4] == "summary":
                    return json.dumps(dict(totalTestCount=1, passedTests=1, failedTests=0,
                                           skippedTests=0, expectedFailures=0))
                name = suite if "-only-testing:Unit/" + suite in commands[-1] else "OtherTests"
                case = dict(nodeType="Test Case", result="Passed", nodeIdentifier=name + "/test()", durationInSeconds=4.5)
                return json.dumps(dict(devices=[dict(deviceId="device")], testNodes=[case]))
            def run(cmd, **kwargs):
                commands.append(cmd)
                self.assertIn("--timings", cmd)
                self.assertEqual(cmd[cmd.index("--timeout") + 1], "1800")
                Path(kwargs["cwd"], "device").write_text("device")
                Path(kwargs["cwd"], "tests.xcresult").mkdir()
                return subprocess.CompletedProcess(cmd, 0, b'Booting...\rDone\nFACTORY_SIM_TIMES {"bootSeconds":2,"testSeconds":7,"other":"secret"}\n')
            def build(cache, *_):
                reused = cache.exists()
                (cache / "src").mkdir(parents=True, exist_ok=True)
                (cache / "src/Unit.swift").write_text("struct ChildTests {}")
                return cache / "plan", reused
            def verify(selected, repeat=1):
                return ios_build.verify(root, "a"*40, "project", "scheme", "Unit", ("runtime", "type"),
                                        selected, [], repeat, test_timeout=1800)
            timings = root / ".swamp/ios-tests/last-run.json"
            with patch.object(ios_build, "build", side_effect=build), \
                    patch.object(subprocess, "check_output", side_effect=output), \
                    patch.object(subprocess, "run", side_effect=run):
                for bad in ("../ChildTests", "A//BTests", "XTests/-skip-testing:Unit", "XTests/"):
                    with self.assertRaises(ValueError):
                        verify([bad])
                self.assertEqual(verify([suite]), 1)
                self.assertIn("-only-testing:Unit/" + suite, commands[0])
                first = json.loads(timings.read_text())
                self.assertTrue(first["focused"])
                self.assertFalse(first["reused"])
                self.assertEqual(first["runs"][0]["partitions"], [{"bootSeconds": 2, "testSeconds": 7, "executionSeconds": 4.5}])
                with self.assertRaisesRegex(ValueError, "No such test suite: ParentTests/RenamedTests"):
                    verify(["ParentTests/RenamedTests"])
                self.assertEqual(len(commands), 1)
                self.assertEqual(verify([], 2), 1)
                self.assertEqual(len(commands), 3)
                for cmd in commands[1:]:
                    self.assertIn("-only-testing:Unit", cmd)
                latest = json.loads(timings.read_text())
                self.assertEqual(len(latest["runs"]), 2)
                self.assertTrue(latest["reused"])
                self.assertFalse(latest["focused"])
                self.assertFalse((timings.parent / "build").exists())
                history = sorted((root / ".swamp/ios-timings").iterdir())
                rows = [json.loads(file.read_text()) for file in history]
                self.assertEqual([(row["group"], row["devices"], row["counts"]["passed"]) for row in rows],
                                 [("focused", 1, 1), ("full", 1, 1), ("full", 1, 1)])
                self.assertCountEqual([row["iteration"] for row in rows], [1, 1, 2])
                with patch.object(ios_build, "partition", side_effect=ValueError("failed")):
                    with self.assertRaisesRegex(ValueError, "failed"):
                        verify([])
                self.assertFalse(json.loads(timings.read_text())["passed"])

    def test_nested_split_serial_fallback_and_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            child = "ParentTests/ChildTests"
            slow = "ParentTests/SlowTests"
            args = (root, "a"*40, "app", "scheme", "Unit", ("runtime", "type"), [], [child, slow])
            ios.record(root / ".swamp/ios-timings", dict(group="full", counts=dict(total=3, passed=3), tests={
                child + "/test()": 1, slow + "/test()": 9, "Other/test()": 5}))
            for bad in (0, True, 1.5, 86401):
                with self.assertRaisesRegex(ValueError, "timeout"):
                    ios_build.verify(*args, test_timeout=bad)
            calls = []
            def partition(plan, target, runtime, kind, env, only, skip, phases, timeout):
                self.assertEqual(timeout, 900)
                calls.append((only, skip))
                if skip:
                    raise ValueError("complement failed")
                return {"total": 1, "passed": 1}, {child + "/test()": 1}
            report = root / ".swamp/ios-tests/last-run.json"
            source = report.parent / "build/src"
            source.mkdir(parents=True)
            (source / "Unit.swift").write_text("struct ChildTests {}; struct SlowTests {}")
            with patch.object(ios_build, "build", return_value=("plan", False)), \
                    patch.object(ios_build, "partition", side_effect=partition), \
                    patch.object(subprocess, "check_output", side_effect=["a"*40, b"", "version"]*2 + ["a"*40, b""]), \
                    patch.object(ios, "capacity", side_effect=[dict(simulators=2, refused=[]), dict(simulators=1, refused=["0.9 cores idle, needs 4"])]):
                with self.assertRaisesRegex(ValueError, "complement failed"):
                    ios_build.verify(*args)
                self.assertCountEqual(calls, [([slow], []), ([], [slow])])
                self.assertFalse(json.loads(report.read_text())["passed"])
                calls.clear()
                self.assertEqual(ios_build.verify(*args), 1)
                self.assertEqual(calls, [([], [])])
                latest = json.loads(report.read_text())
                self.assertTrue(latest["passed"])
                self.assertEqual(latest["parallel"]["refused"], ["0.9 cores idle, needs 4"])
            case = dict(nodeType="Test Case", result="Passed", nodeIdentifier=child + "/test()")
            with self.assertRaises(ios.ReportError):
                ios.observations(dict(testNodes=[case]), ["ParentTests"], [child])

    def test_lock_wait_is_included_even_on_build_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            with patch.object(ios_build.time, "monotonic", side_effect=[0, 350, 351, 366, 367]), \
                    patch.object(subprocess, "check_output", side_effect=["a"*40, b"", "version"]), \
                    patch.object(ios_build, "build", side_effect=ValueError("failed")):
                with self.assertRaisesRegex(ValueError, "failed"):
                    ios_build.verify(root, "a"*40, "app", "scheme", "Unit", ("runtime", "type"), [], [])
            report = json.loads((root / ".swamp/ios-tests/last-run.json").read_text())
            self.assertEqual((report["lockWaitSeconds"], report["buildSeconds"], report["totalSeconds"]),
                             (350, 15, 367))
            self.assertFalse(report["passed"])

    def test_cache_rejects_changed_products(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            plan = folder / "app.xctestrun"
            plan.write_text("first")
            original = ios_build.digest(folder)
            plan.write_text("tampered")
            self.assertNotEqual(ios_build.digest(folder), original)
            (folder / "link").symlink_to(Path(__file__).resolve())
            with self.assertRaises(ValueError):
                ios_build.digest(folder)

    def test_a_build_is_reused_only_for_its_own_key_products_and_checkout(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache, env = Path(tmp), {"PATH": os.environ["PATH"]}
            def git(*args):
                return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", *args],
                                      cwd=cache / "src", check=True, capture_output=True, text=True).stdout.strip()
            source, plan = cache / "src/fixture.json", cache / "derived/Build/Products/app.xctestrun"
            source.parent.mkdir()
            source.write_text("committed")
            git("init", "-q")
            git("add", ".")
            git("commit", "-qm", "one")
            key = dict(head=git("rev-parse", "HEAD"), xcode="1")
            self.assertIsNone(ios_build.kept(cache, key, env))
            with self.assertRaisesRegex(ValueError, "found 0"):
                ios_build.keep(cache, key)
            plan.parent.mkdir(parents=True)
            plan.write_text("built")
            self.assertIsNone(ios_build.kept(cache, key, env), "An unfinished build has no receipt")
            metadata = cache / "src/Package.resolved"
            metadata.write_text("generated by build")
            self.assertEqual(ios_build.keep(cache, key), plan)
            self.assertEqual(ios_build.kept(cache, key, env), plan)
            extra = cache / "src/Extra.swift"
            extra.write_text("added after build")
            self.assertIsNone(ios_build.kept(cache, key, env))
            extra.unlink()
            metadata.write_text("changed")
            self.assertIsNone(ios_build.kept(cache, key, env))
            metadata.write_text("generated by build")
            self.assertEqual(ios_build.kept(cache, key, env), plan)
            self.assertIsNone(ios_build.kept(cache, dict(key, xcode="2"), env))
            for file, original in ((source, "committed"), (plan, "built")):
                file.write_text("changed")
                self.assertIsNone(ios_build.kept(cache, key, env), file.name)
                file.write_text(original)
                self.assertEqual(ios_build.kept(cache, key, env), plan)
            git("commit", "-qm", "two", "--allow-empty")
            self.assertIsNone(ios_build.kept(cache, key, env), "The checkout moved to another commit")
            self.assertEqual(ios_build.intact(cache, key), plan, "Xcode can still build upon it")

    def test_a_build_is_used_once_if_its_checkout_links_out_of_itself_or_nowhere(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp).resolve()
            plan, link, key = cache / "derived/Build/Products/app.xctestrun", cache / "src/link", dict(head="a" * 40)
            plan.parent.mkdir(parents=True)
            plan.write_text("built")
            link.parent.mkdir()
            (cache / "src/file").write_text("source")
            for target, kept in [("../derived", False), ("nowhere", False), ("link", False), ("file", True)]:
                link.symlink_to(target)
                with contextlib.redirect_stderr(io.StringIO()) as said:
                    self.assertEqual(ios_build.keep(cache, key), plan, "This check can still use it")
                self.assertEqual((cache / "receipt.json").exists(), kept, target)
                self.assertEqual("Build not kept" in said.getvalue(), not kept, target)
                link.unlink()
            (plan.parent / "link").symlink_to(cache / "src")
            with self.assertRaisesRegex(ValueError, "Link outside its folder: link"):
                ios_build.keep(cache, key)

    def test_a_mirrored_checkout_has_the_same_files_and_only_changes_are_written(self):
        with tempfile.TemporaryDirectory() as directory:
            fresh, copy = Path(directory) / "fresh", Path(directory) / "copy"
            def write(root, files):
                for name, content in files.items():
                    (root / name).parent.mkdir(parents=True, exist_ok=True)
                    (root / name).write_text(content)
            write(copy, {"same.swift": "a", "edited.swift": "old!", "mode.sh": "run", "gone/deep/removed.swift": "x", "made/by/xcode.resolved": "y",
                         "becomes_folder": "file", "becomes_file/inner": "z", "becomes_link/inner": "z"})
            (copy / "link").symlink_to("same.swift")
            for path in copy.rglob("*"):
                os.utime(path, (1, 1), follow_symlinks=False)
            write(fresh, {"same.swift": "a", "edited.swift": "new!", "mode.sh": "run", "added/new.swift": "b", "becomes_folder/inner": "c",
                          "becomes_file": "d"})
            (fresh / "mode.sh").chmod(0o755)
            (fresh / "link").symlink_to("edited.swift")
            (fresh / "becomes_link").symlink_to("added")
            ios_build.mirror(fresh, copy)
            def listing(root):
                return {str(path.relative_to(root)): (path.lstat().st_mode, os.readlink(path) if path.is_symlink() else path.is_file() and path.read_text())
                        for path in root.rglob("*")}
            self.assertEqual(listing(copy), listing(fresh))
            untouched = {str(path.relative_to(copy)) for path in copy.rglob("*") if path.lstat().st_mtime == 1}
            self.assertEqual(untouched, {"same.swift"})

    def test_shards_and_repetitions(self):
        self.assertEqual(ios.partitions([], ["One"], True), [(["One"], []), ([], ["One"])])
        self.assertEqual(ios.partitions(["One", "One"], [], True), [(["One"], [])])
        self.assertEqual(ios.partitions([], ["One"], False), [([], [])])
        self.assertEqual(ios.partitions(["Host"], [["Host/A"], ["Host/B"]], True),
                         [(["Host/A"], []), (["Host/B"], []), (["Host"], ["Host/A", "Host/B"])])
        sample = ({"total": 1}, {"One/test": 1.0})
        with self.assertRaises(ios.ReportError):
            ios.combine([sample, sample])
        with self.assertRaises(ios.ReportError):
            ios.combine([sample], {"Other/test": 1.0})

    def test_result_is_bound_to_device_and_selection(self):
        case = dict(nodeType="Test Case", result="Passed", nodeIdentifier="One/test()")
        tree = dict(devices=[dict(deviceId="ours")], testNodes=[case])
        summary = dict(totalTestCount=1, passedTests=1, failedTests=0, skippedTests=0, expectedFailures=0)
        self.assertEqual(ios.counts(tree, summary, "ours")["passed"], 1)
        for other, device in [(summary,"foreign"), (dict(summary, passedTests=2),"ours")]:
            with self.assertRaises(ios.ReportError):
                ios.counts(tree, other, device)
        with self.assertRaises(ios.ReportError):
            ios.observations(tree, ["Missing"], [])

    def test_a_parameterised_case_takes_the_sum_of_its_arguments(self):
        def case(took, *runs):
            children = [dict(nodeType="Arguments", name=str(n), durationInSeconds=run) for n, run in enumerate(runs)]
            return dict(nodeType="Test Case", result="Failed", nodeIdentifier="One/test(_:)", durationInSeconds=took, children=children)
        # Xcode gives the case itself the mean of its arguments.
        rows = ios.observations(dict(testNodes=[case(2, 1, 2, 3)]), [], [])
        self.assertEqual(rows, {"One/test(_:)": 6})
        self.assertEqual(ios.seconds(case(2)), 2)
        for bad in (case(-1), case(float("nan")), case("2"), case(True), case(2, 1, -1)):
            with self.assertRaises(ios.ReportError):
                ios.seconds(bad)
        plain = dict(nodeType="Test Case", result="Failed", nodeIdentifier="Parent/One/plain()")
        odd = dict(nodeType="Test Case", result="Failed", nodeIdentifier="One/test() secret")
        passed = dict(nodeType="Test Case", result="Passed", nodeIdentifier="One/passed()")
        self.assertEqual(ios.failed_names(dict(testNodes=[case(1), plain, odd, passed])), ["One/test(_:)", "Parent/One/plain()"])

    def test_suites_are_dealt_out_by_time_and_nothing_is_left_out(self):
        times = {"Host/own()": 30, "Host/A/a()": 50, "Host/B/b()": 40, "Host/C/c()": 25, "Host/C/d()": 5, "Logic/x()": 10}
        suites = ["Host/A", "Host/B", "Host/C", "Host/New"]
        first, = ios.balance(times, suites)
        self.assertEqual(first, ["Host/A", "Host/C"])
        self.assertEqual(ios.balance({"A/x()": 1, "B/x()": 2, "C/x()": 3, "D/x()": 4, "rest()": 5}, list("ABCD")), [["C", "D"]], "The longest go first")
        self.assertEqual(ios.balance({}, suites), [suites], "Without a history they all go beside the rest")
        self.assertEqual(ios.balance({}, suites, 3), [["Host/A", "Host/C"], ["Host/B", "Host/New"]])
        self.assertEqual(ios.balance(times, suites, 1), [])
        self.assertEqual(ios.balance(times, []), [])
        for shards in (2, 3):
            listed = ios.balance(times, suites, shards)
            parts = ios.partitions([], listed, True)
            self.assertEqual(len(parts), shards)
            for name in [*times, "Host/New/e()", "Brand/new()"]:
                ran = [only for only, skip in parts if (not only or ios.matches(name, only)) and not ios.matches(name, skip)]
                self.assertEqual(len(ran), 1, name)

    def test_a_renamed_suite_is_no_longer_declared(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "Tests").mkdir()
            (root / "Tests/A.swift").write_text("extension Host {\n@Suite struct ATests {}\n}\nfinal class BTests: XCTestCase {}")
            (root / "Tests/C.m").write_text("@implementation CTests\n@end")
            (root / "notes.md").write_text("struct DTests")
            self.assertEqual(ios.declared(["Host/ATests", "BTests", "CTests", "DTests", "Host/OldTests"], root),
                             ["Host/ATests", "BTests", "CTests"])

    def test_every_reason_against_one_more_simulator_is_given(self):
        def capacity(load=5, idle="80.0", memory=48 * 2**30, free=60, disk=100 * 2**30, cores=14):
            def output(cmd, **_):
                return {"top": f"CPU usage: 9% idle\nCPU usage: 1% user, {idle}% idle", "sysctl": str(memory),
                        "memory_pressure": f"System-wide memory free percentage: {free}%"}[cmd[0]]
            with patch.object(subprocess, "check_output", side_effect=output), patch.object(os, "cpu_count", return_value=cores), \
                    patch.object(os, "getloadavg", return_value=(load, 0, 0)), \
                    patch.object(ios.shutil, "disk_usage", return_value=type("Usage", (), dict(free=disk))):
                self.assertEqual(ios.room("/"), ios.capacity("/")["simulators"] > 1)
                return ios.capacity("/")
        spare = capacity()
        self.assertEqual((spare["simulators"], spare["refused"], spare["load"], spare["idlePercent"], spare["cores"]), (3, [], 5, 80, 14))
        pair = capacity(idle="42.1", free=29)
        self.assertEqual((pair["simulators"], pair["refused"]), (2, ["5.9 cores idle, needs 6", "29% memory free, needs 30%"]))
        self.assertEqual(capacity(idle="28")["refused"], ["3.9 cores idle, needs 4"])
        self.assertEqual(capacity(idle="43", load=300)["simulators"], 3, "Load that only waits leaves the cores free")
        self.assertEqual(capacity(cores=4, load=1, idle="12.5", memory=16 * 2**30, free=9, disk=20 * 2**30)["refused"],
                         ["4 cores, needs 8", "0.5 cores idle, needs 4", "16 GB memory, needs 32", "9% memory free, needs 20%",
                          "20 GB disk free, needs over 20"])
        with patch.object(subprocess, "check_output", side_effect=subprocess.TimeoutExpired("top", 5)):
            self.assertEqual(ios.capacity("/"), dict(simulators=1, refused=["this Mac could not be measured (TimeoutExpired)"]))
            self.assertFalse(ios.room("/"))

    def test_timing_history_is_bounded_and_never_stops_a_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / "timings"
            self.assertEqual(ios.last_times(folder), {})
            def row(ended, tests, failed=0, group="full"):
                return dict(ended=ended, group=group, tests=tests,
                            counts=dict(total=len(tests), passed=len(tests) - failed, failed=failed, skipped=0))
            start = 1_800_000_000_000
            for n in range(4):
                ios.record(folder, row(start + n, {"One/a()": n}), keep=3)
            self.assertEqual(sorted(file.name[:13] for file in folder.iterdir()), [str(start + n) for n in (1, 2, 3)])
            self.assertEqual(ios.last_times(folder), {"One/a()": 3})
            # Only a full run that passed says how long the whole suite takes.
            ios.record(folder, row(start + 4, {"One/a()": 9}, failed=1))
            ios.record(folder, row(start + 5, {"One/a()": 9}, group="focused"))
            unfinished = ios.record(folder, dict(ended=start + 6, group="full", phases={"boot": 300}))
            self.assertTrue(unfinished.name.endswith("-unfinished.json"))
            (folder / f"{start + 7}-{'0' * 32}.json").write_text("{")
            self.assertEqual(ios.last_times(folder), {"One/a()": 3})
            (folder / "notes.txt").write_text("not a receipt")
            for bad in (row(start + 8, {"One/a()": float("nan")}), dict(tests=object())):
                self.assertIsNone(ios.record(folder, bad, keep=1))
            self.assertIsNone(ios.record(folder / "notes.txt", row(start + 9, {"One/a()": 1})))
            self.assertTrue((folder / "notes.txt").exists())
            self.assertFalse([file for file in folder.iterdir() if "NaN" in file.read_text()])

    def test_a_step_that_fails_still_has_its_time(self):
        phases = {}
        with self.assertRaises(KeyError), patch.object(ios.time, "monotonic", side_effect=[1, 3.5]):
            with ios.timed(phases, "boot"):
                raise KeyError
        self.assertEqual(phases, {"boot": 2.5})


class Ready(unittest.TestCase):
    """The prepared simulator, against a stand-in for CoreSimulator that notes when each device was last used."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        path = patch.object(simulator, "TEMPLATES", Path(temp.name).resolve())
        path.start()
        self.addCleanup(path.stop)
        self.build, self.devices, self.uses = "1A1", {}, 0
        for target, name, stand_in in [(simulator, "simctl", self.simctl), (simulator, "settle", lambda _: None),
                                       (simulator.subprocess, "run", lambda cmd, **_: self.simctl(*cmd[2:]))]:
            replaced = patch.object(target, name, stand_in)
            replaced.start()
            self.addCleanup(replaced.stop)

    def simctl(self, action, *args, **_):
        if action == "list":
            return json.dumps(dict(runtimes=[dict(identifier="runtime", buildversion=self.build)],
                                   devices=dict(runtime=list(self.devices.values()))))
        if action in ("create", "clone"):
            udid = str(uuid.uuid4()).upper()
            source = self.devices[args[0]] if action == "clone" else dict(deviceTypeIdentifier=args[1])
            self.devices[udid] = dict(source, name=args[action == "clone"], udid=udid, state="Shutdown", cloned=action == "clone")
            return udid
        device = self.devices[args[0]]
        if action == "bootstatus":
            self.uses += 1
            device.update(state="Booted", lastUsedAt=f"use {self.uses}")
        elif action == "delete":
            del self.devices[args[0]]
        elif action == "shutdown":
            device.update(state="Shutdown", lastUsedAt=f"shutdown {self.uses}")
        else:
            device.update(dict(name=args[1]) if action == "rename" else dict(state="Shutdown"))

    def made(self, kind="phone"):
        return self.devices[simulator.new("check", kind, "runtime")]

    def test_unowned_templates_are_never_cloned_or_removed(self):
        personal = self.simctl("create", "factory-ready-personal", "phone", "runtime")
        legacy = self.simctl("create", "factory-ready 1A1 use 1", "phone", "runtime")
        self.assertIsNone(simulator.ready("phone", "runtime"))
        simulator.prepare("phone", "runtime")
        self.assertIn(personal, self.devices)
        self.assertIn(legacy, self.devices)
        owned = simulator.ready("phone", "runtime")
        self.devices[owned]["name"] = "factory-ready-personal"
        self.assertIsNone(simulator.ready("phone", "runtime"))
        self.assertFalse(self.made()["cloned"])

    def test_prepare_waits_for_delayed_shutdown_timestamp(self):
        polls = 0
        def delayed(action, *args, **kwargs):
            nonlocal polls
            if action == "list" and args[0] == "devices" and self.devices:
                item = next(iter(self.devices.values()))
                if item.get("state") == "Shutdown":
                    polls += 1
                    if polls == 3:
                        item["lastUsedAt"] = "shutdown complete"
            result = self.simctl(action, *args, **kwargs)
            if action == "shutdown":
                self.devices[args[0]]["lastUsedAt"] = f"use {self.uses}"
            return result
        with patch.object(simulator, "simctl", side_effect=delayed), patch.object(time, "sleep"):
            self.assertTrue(simulator.prepare("phone", "runtime"))
            self.assertTrue(self.made()["cloned"])
            self.assertFalse(simulator.prepare("phone", "runtime"))

    def test_renamed_device_does_not_hide_its_replacement(self):
        simulator.prepare("phone", "runtime")
        original, = self.devices
        self.devices[original]["name"] = "personal"
        records = simulator.templates
        def renamed_first(*args):
            return sorted(records(*args), key=lambda pair: pair[1]["udid"] != original)
        with patch.object(simulator, "templates", side_effect=renamed_first):
            self.assertTrue(simulator.prepare("phone", "runtime"))
            replacement = simulator.ready("phone", "runtime")
            self.assertIn(replacement, self.devices)
            self.assertNotEqual(replacement, original)
            self.assertEqual(self.devices[original]["name"], "personal")

    def test_cleanup_checks_identity_again_after_shutdown_and_confirms_removal(self):
        token = uuid.uuid4().hex
        device = self.simctl("create", "factory-kit-" + token, "phone", "runtime")
        record = dict(udid=device, token=token, runtime="runtime", deviceType="phone")
        with patch.object(simulator, "simctl", side_effect=lambda cmd, *a, **kw:
                          "" if cmd == "delete" else self.simctl(cmd, *a, **kw)):
            self.assertFalse(simulator.release(record))
        self.simctl("bootstatus", device)
        def rename(action, *args, **options):
            if action == "shutdown":
                self.devices[device]["name"] = "changed"
            return self.simctl(action, *args, **options)
        with patch.object(simulator, "simctl", side_effect=rename), self.assertRaises(ValueError):
            simulator.release(record)
        self.assertIn(device, self.devices)

    def test_a_check_clones_the_ready_simulator_and_without_one_makes_its_own(self):
        self.assertFalse(self.made()["cloned"])
        self.assertTrue(simulator.prepare("phone", "runtime"))
        for _ in range(2):
            check = self.made()
            self.assertEqual((check["cloned"], check["name"], check["state"]), (True, "check", "Shutdown"))
        self.assertFalse(self.made("tablet")["cloned"])
        with patch.object(simulator, "simctl", side_effect=[subprocess.TimeoutExpired("simctl", 10), "NEW"]):
            self.assertEqual(simulator.new("check", "phone", "runtime"), "NEW")

    def test_one_started_since_or_made_for_another_build_is_not_cloned_and_is_replaced(self):
        for outdate in [lambda ready: self.simctl("bootstatus", ready), lambda _: setattr(self, "build", "1A2")]:
            self.devices.clear()
            simulator.prepare("phone", "runtime")
            self.assertFalse(simulator.prepare("phone", "runtime"), "One is enough")
            first, = self.devices
            outdate(first)
            self.assertFalse(self.made()["cloned"])
            self.simctl("shutdown", first)
            self.assertFalse(self.made()["cloned"])
            self.assertTrue(simulator.prepare("phone", "runtime"))
            self.assertNotIn(first, self.devices)
            self.assertTrue(self.made()["cloned"])

    def test_one_that_is_running_is_not_cloned(self):
        simulator.prepare("phone", "runtime")
        ready, = self.devices
        self.devices[ready]["state"] = "Booted"
        self.assertFalse(self.made()["cloned"])

    def test_a_signal_to_the_group_cannot_interrupt_the_making_of_a_simulator(self):
        self.doCleanups()
        for source, action in [("READY", "clone"), (None, "create")]:
            with patch.object(simulator, "ready", return_value=source), \
                    patch.object(subprocess, "check_output", return_value="NEW\n") as call:
                self.assertEqual(simulator.new("check", "phone", "runtime"), "NEW")
            self.assertEqual((call.call_args.args[0][2], call.call_args.kwargs["start_new_session"]), (action, True))
            self.assertEqual(call.call_args.kwargs["timeout"], 60, "A busy Mac has needed over 15 seconds")

    def test_a_preparation_that_breaks_off_leaves_nothing_behind(self):
        with patch.object(simulator, "settle", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            simulator.prepare("phone", "runtime")
        self.assertEqual(self.devices, {})
        self.assertFalse(list(simulator.TEMPLATES.glob("*.json")))

    def test_what_a_killed_preparation_leaves_is_never_cloned_and_goes_with_the_next_one(self):
        asked = patch.object(simulator, "simctl", lambda action, *a, **k: kill() if action == "create" else self.simctl(action, *a, **k))
        for step, state in [(asked, "Shutdown"), (patch.object(simulator, "settle", kill), "Booted")]:
            self.devices.clear()
            for record in simulator.TEMPLATES.glob("*.json"):
                record.unlink()
            with step:
                killed(self, lambda: simulator.prepare("phone", "runtime"))
            path, = simulator.TEMPLATES.glob("*.json")
            record = json.loads(path.read_text())
            # CoreSimulator outlives the preparation, and here it lives in this process.
            left = record.get("udid") or str(uuid.uuid4()).upper()
            self.devices[left] = dict(udid=left, name=simulator.READY + record["token"], deviceTypeIdentifier="phone",
                                      state=state, lastUsedAt="use 1", cloned=False)
            with self.subTest(state):
                self.assertFalse(self.made()["cloned"], "It isn't ready")
                self.assertTrue(simulator.prepare("phone", "runtime"))
                self.assertNotIn(left, self.devices)
                self.assertFalse(path.exists())
                self.assertTrue(self.made()["cloned"])

    def test_it_is_ready_once_it_has_been_quiet_for_three_looks(self):
        self.doCleanups()
        for used, looks in [([0, 9, 18, 18.5, 30, 30.5, 31, 31.5], 7), (range(0, 9999, 9), 59)]:
            clock = iter(range(0, 9999, 5))
            with patch.object(simulator, "cpu_seconds", side_effect=used), patch.object(simulator.time, "sleep") as sleep, \
                    patch.object(simulator.time, "monotonic", side_effect=clock):
                simulator.settle("device")
            self.assertEqual(sleep.call_count, looks)

    def test_only_the_simulators_own_processes_are_counted(self):
        table = "1 0 9:00.00 /sbin/launchd\n7 1 0:01.50 launchd_sim /Devices/OURS/data\n8 7 1:00.25 SpringBoard\n" \
                "9 8 01:00:00.00 child\n5 1 2:00.00 launchd_sim /Devices/THEIRS/data\n6 5 3:00.00 SpringBoard\n"
        with patch.object(subprocess, "check_output", return_value=table):
            self.assertEqual(simulator.cpu_seconds("OURS"), 1.5 + 60.25 + 3600)


class Cleanup(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()

    def check_formal(self, command, status, limit=10, terminate=False, launcher=False, denied=False):
        subprocess.run(["git", "init", "-q"], cwd=self.root, check=True)
        marker = self.root / "scratch-name"
        unrelated = self.root / "tmp.unrelated"
        unrelated.mkdir()
        budget = str(uuid.uuid4())
        script = self.root / "skills/formal-model/budget.py"
        script.parent.mkdir(parents=True)
        script.write_bytes(BUDGET.read_bytes())
        setup = '''set -eu
test "$TMPDIR" = "$TMP" && test "$TMP" = "$TEMP"
dir="$(mktemp -d "$TMPDIR/tlc.XXXXXX")"
mkdir "$dir/states"
echo sample > "$dir/states/1"
echo "$dir" > scratch-name
'''
        env = dict(os.environ, TMPDIR=str(self.root))
        if launcher:
            # Run the shipped shell entry point with a fake JVM. Fail if it uses
            # a platform default instead of the supervisor's scratch directory.
            java = self.root / "java"
            java.write_text("""#!/bin/sh
set -eu
while test "$1" != "-metadir"; do shift; done
mkdir "$2"
echo sample > "$2/state"
dirname "$2" > scratch-name
exec sleep 30
""")
            java.chmod(0o700)
            mktemp = self.root / "mktemp"
            mktemp.write_text("""#!/bin/sh
set -eu
test "$2" = "$TMPDIR/tlc.XXXXXX"
exec /usr/bin/mktemp "$@"
""")
            mktemp.chmod(0o700)
            env.update(PATH=str(self.root)+os.pathsep+env["PATH"], TLA2TOOLS_JAR=str(java))
            setup = 'exec bash "$0"'
            command = ""
        args = ["sh", "-c", setup + command, str(KIT/"formal/delivery-lifecycle/check.sh")]
        python = [sys.executable]
        if denied:
            python += ["-c", """import os, runpy, sys
def deny(pid, sig):
    raise PermissionError("simulated denial after exit")
os.killpg = deny
sys.argv.pop(0)
runpy.run_path(sys.argv[0], run_name="__main__")
"""]
        with subprocess.Popen([*python, str(script), budget, str(limit),
                               "--", *args], cwd=self.root,
                              env=env,
                              stderr=subprocess.PIPE, text=True) as proc:
            if terminate:
                deadline = time.monotonic() + 5
                while not marker.exists() and time.monotonic() < deadline and proc.poll() is None:
                    time.sleep(.02)
                proc.terminate()
            _, error = proc.communicate(timeout=8)
            self.assertEqual(proc.returncode, status, error)
        scratch = Path(marker.read_text().strip()).parent
        self.assertEqual(scratch.parent, self.root)
        self.assertFalse(scratch.exists())
        self.assertTrue(unrelated.is_dir())
        store = self.root / ".git"
        if (self.root / ".swamp.yaml").exists():
            self.assertTrue((self.root / ".swamp/factory-cleanup/tlc.ok").is_file())
            store = self.root / ".swamp/factory-evidence"
        state = json.loads((store / f"factory-formal-{budget}.json").read_text())
        self.assertFalse(state["running"])
        self.assertEqual(state["attempts"], 1)
        self.assertEqual(state["timeouts"], int(status == 124))

    def test_controller_records_only_completed_cleanup(self):
        (self.root / ".swamp.yaml").touch()
        self.check_formal("exit 12", 12)
        stamp = self.root / ".swamp/factory-cleanup/simulator.ok"
        self.root = self.root / ".swamp/factory-simulators"
        self.root.mkdir()
        self.set_device()
        with patch.object(simulator, "release", side_effect=OSError("simulated failure")):
            self.assertEqual(self.run_check(0), 125)
        self.assertFalse(stamp.exists())
        self.assertEqual(self.run_check(0), 0)
        self.assertTrue(stamp.is_file())

    def test_formal_exit_survives_denied_group_cleanup(self):
        for status in (0, 12):
            with self.subTest(status=status), tempfile.TemporaryDirectory(dir=self.root) as run:
                with patch.object(self, "root", Path(run)):
                    self.check_formal(f"exit {status}", status, denied=True)

    def test_simulator_exit_survives_denied_group_cleanup(self):
        with patch.object(os, "killpg", side_effect=PermissionError) as kill:
            for status in (0, 65):
                with self.subTest(status=status):
                    self.assertEqual(simulator.execute(
                        ["sh", "-c", f"exit {status}"], "fixture", 5, []), status)
            self.assertEqual(kill.call_count, 2)

    def test_success(self):
        self.check_formal("exit 0", 0)

    def test_counterexample(self):
        self.check_formal("exit 12", 12)

    def test_timeout(self):
        self.check_formal("sleep 30", 124, limit=1)

    def test_packaged_launcher_timeout(self):
        self.check_formal("", 124, limit=2, launcher=True)

    def test_cancel(self):
        self.check_formal("sleep 30", 128 + signal.SIGTERM, terminate=True)

    def set_device(self):
        self.device = str(uuid.uuid4()).upper()
        self.actions = []
        self.item = dict(udid=self.device, name="factory-sample-tablet",
                         deviceTypeIdentifier="type", state="Booted")

        def fake(*args, **_kwargs):
            self.actions.append(args)
            if args[0] == "create":
                self.item.update(name=args[1], state="Booted")
                return self.device
            if args[0] == "list":
                return json.dumps({"devices": {"runtime": [] if self.item["state"] == "Deleted" else [self.item]}})
            self.assertEqual(args[1], self.device)
            self.item["state"] = "Shutdown" if args[0] == "shutdown" else "Deleted"
            return ""

        stub = patch.object(simulator, "simctl", side_effect=fake)
        self.addCleanup(stub.stop)
        stub.start()

    def run_check(self, exit_code, boot_code=0, phases=None):
        def execute(command, device, *_):
            self.assertEqual(device, self.device)
            return boot_code if command[0] == "/usr/bin/xcrun" else exit_code

        with patch.object(simulator, "execute", side_effect=execute):
            return simulator.run(self.root, "type", "runtime", ["test", "{udid}"], 1, [], phases)

    def test_simulator_phases_on_failure(self):
        self.set_device()
        phases = {}
        with patch.object(simulator.time, "monotonic", side_effect=[0, 1, 1, 5, 5, 8, 8, 10]):
            self.assertEqual(self.run_check(65, phases=phases), 65)
        self.assertEqual(phases, dict(createSeconds=1, bootSeconds=4, testSeconds=3, cleanupSeconds=2))
        phases = {}
        self.assertEqual(self.run_check(0, 1, phases), 1)
        self.assertNotIn("testSeconds", phases)
        self.assertIn("cleanupSeconds", phases)

    def test_owned_device_is_released_on_each_exit(self):
        self.set_device()
        for status, boot in [(0, 0), (65, 0), (124, 0), (143, 0), (0, 1)]:
            self.assertEqual(self.run_check(status, boot), boot or status)
            self.assertEqual([a for a in self.actions if a[0] != "list"][-2:], [("shutdown", self.device), ("delete", self.device)])
            self.assertFalse(list(self.root.glob("*.json")))

    def test_a_simulator_made_while_the_run_was_cancelled_is_released_unused(self):
        self.set_device()
        cancelled, make = [], simulator.new
        def new(*args):
            cancelled.append(signal.SIGTERM)
            return make(*args)
        with patch.object(simulator, "new", new), patch.object(simulator, "execute", side_effect=AssertionError):
            self.assertEqual(simulator.run(self.root, "type", "runtime", ["test", "{udid}"], 1, cancelled), 128 + signal.SIGTERM)
        self.assertEqual([a for a in self.actions if a[0] != "list"][-2:], [("shutdown", self.device), ("delete", self.device)])
        self.assertFalse(list(self.root.glob("*.json")))

    def test_failure_retains_record_and_recovery_skips_active_and_renamed_devices(self):
        self.set_device()
        with patch.object(simulator, "release", side_effect=OSError("simulated failure")):
            self.assertEqual(self.run_check(0), 125)
        receipt, = self.root.glob("*.json")
        self.assertEqual(json.loads(receipt.read_text())["udid"], self.device)
        name = self.item["name"]
        simulator.recover(self.root, True)
        self.item.update(state="Shutdown", name="factory-sample-tablet")
        simulator.recover(self.root, True)
        self.item["name"] = name
        with receipt.open() as active:
            fcntl.flock(active, fcntl.LOCK_EX)
            simulator.recover(self.root, True)
        self.assertFalse(any(cmd[0] == "delete" for cmd in self.actions))
        self.assertTrue(receipt.exists())
        simulator.recover(self.root, True)
        self.assertEqual(self.actions[-2], ("delete", self.device))
        self.assertFalse(receipt.exists())

    def test_a_killed_check_leaves_a_record_that_finds_its_simulator(self):
        self.set_device()
        def check():
            with simulator.lease(self.root, "type", "runtime", kill):
                pass
        def recover():
            with contextlib.redirect_stderr(io.StringIO()):
                return simulator.recover(self.root, True)
        killed(self, check)
        receipt, = self.root.glob("*.json")
        self.item["state"] = "Deleted"
        self.assertEqual(recover(), 0)
        self.assertTrue(receipt.exists(), "CoreSimulator can still finish it")
        self.item.update(name="factory-kit-" + receipt.stem, state="Shutdown", deviceTypeIdentifier="other")
        self.assertEqual(recover(), 0)
        self.assertFalse([action for action in self.actions if action[0] == "delete"], "Another type is not ours")
        self.item["deviceTypeIdentifier"] = "type"
        self.assertEqual(recover(), 1)
        self.assertEqual((self.actions[-2], receipt.exists()), (("delete", self.device), False))

        killed(self, check)
        self.actions.clear()
        with patch.object(simulator.time, "time", return_value=time.time() + 301):
            self.assertEqual(recover(), 1, "After five minutes it will not turn up any more")
        self.assertEqual([action[0] for action in self.actions], ["list"])
        self.assertFalse(list(self.root.glob("*.json")))

    def test_only_a_request_that_was_cut_off_is_followed_up(self):
        self.set_device()
        limit = subprocess.TimeoutExpired("simctl", 60)
        def wrapped(_):
            try:
                raise limit
            except subprocess.TimeoutExpired:
                raise ValueError("timed out")
        def late(name):
            simulator.simctl("create", name)
            raise limit
        def raising(error):
            def make(_):
                raise error
            return make
        def lease(make):
            with simulator.lease(self.root, "type", "runtime", make):
                self.fail("There is no device")
        def run(make):
            with patch.object(simulator, "new", lambda name, *_: make(name)):
                simulator.run(self.root, "type", "runtime", ["test", "{udid}"], 1, [])
        for make, error, left in [
            (raising(limit), subprocess.TimeoutExpired, 1), (wrapped, ValueError, 1), (raising(KeyboardInterrupt()), KeyboardInterrupt, 1),
            (raising(subprocess.CalledProcessError(149, "simctl")), subprocess.CalledProcessError, 0),
            (raising(ValueError("stopped before it was asked for")), ValueError, 0), (lambda _: "no UDID", ValueError, 0),
            (late, subprocess.TimeoutExpired, 0),
        ]:
            for caller in (lease, run):
                self.item["state"] = "Deleted"
                with self.subTest(caller=caller.__name__, error=error.__name__, left=left), contextlib.redirect_stderr(io.StringIO()):
                    with self.assertRaises(error):
                        caller(make)
                    records = list(self.root.glob("*.json"))
                    self.assertEqual((len(records), self.item["state"]), (left, "Deleted"))
                    for record in records:
                        record.unlink()

    def test_a_record_that_cannot_be_saved_does_not_stay_and_no_simulator_is_asked_for(self):
        self.set_device()
        self.item["state"] = "Deleted"
        full = OSError(28, "No space left on device")
        with patch.object(os, "fsync", side_effect=full), self.assertRaises(OSError) as caught:
            with simulator.lease(self.root, "type", "runtime", lambda _: self.fail("Asked for one")):
                self.fail("There is no device")
        self.assertIs(caught.exception, full)
        self.assertEqual(list(self.root.glob("*.json")), [])

    def test_a_slow_listing_is_waited_for_and_an_unconfirmed_removal_is_an_error(self):
        with patch.object(subprocess, "check_output", return_value='{"devices": {}}') as call:
            self.assertIsNone(simulator.identity(dict(udid=str(uuid.uuid4()), token=uuid.uuid4().hex), "factory-kit-"))
        self.assertEqual(call.call_args.kwargs["timeout"], 60)
        self.set_device()
        for failure in (dict(return_value=False), dict(side_effect=subprocess.TimeoutExpired("simctl", 60))):
            with patch.object(simulator, "release", **failure), contextlib.redirect_stderr(io.StringIO()), \
                    self.assertRaisesRegex(OSError, "Could not confirm simulator removal"):
                with simulator.lease(self.root, "type", "runtime", lambda name: simulator.simctl("create", name)) as device:
                    self.assertEqual(device, self.device)
        self.assertEqual(len(list(self.root.glob("*.json"))), 2, "The records stay for the next check")

    def test_binds_exact_device_and_stops_hanging_command(self):
        self.assertEqual(simulator.execute(
            ["sh", "-c", 'test "$FACTORY_SIMULATOR_UDID" = "{udid}"'], "fixture", 2, []), 0)
        self.assertEqual(simulator.execute(["sleep", "20"], "fixture", .1, []), 124)


if __name__ == "__main__":
    unittest.main()
