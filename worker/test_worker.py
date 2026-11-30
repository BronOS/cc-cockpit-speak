"""The worker's queue, pieces, lock and socket, with a fake voice and no sound: python3 -m unittest discover -s worker.

Runs on any Python 3.10+ (only the standard library is imported with the fake voice). The real voices are checked by
the install's --check step and by hand (the report's measurements), never here: they need the installed env."""
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import speak_worker as w  # noqa: E402

DEADLINE = 5.0  # seconds: every wait in these tests gives up by then, so a red test fails fast


def until(cond, what="condition"):
    end = time.monotonic() + DEADLINE
    while time.monotonic() < end:
        if cond():
            return
        time.sleep(0.005)
    raise AssertionError(f"timed out waiting for {what}")


class Pieces(unittest.TestCase):
    def test_first_piece_is_the_first_sentence_alone(self):
        self.assertEqual(w.chunks(["One. Two is here. Three."]), ["One.", "Two is here. Three."])
        self.assertEqual(w.chunks([]), [])

    def test_later_pieces_are_at_most_the_size(self):
        text = "First. " + " ".join(f"Sentence number {i} is here." for i in range(40))
        parts = w.chunks([text], size=100)
        self.assertEqual(parts[0], "First.")
        self.assertTrue(all(len(p) <= 100 for p in parts[1:]))
        self.assertEqual(" ".join(parts), text)

    def test_paragraphs_are_lines(self):
        self.assertEqual(w.pieces("Hello there.\n\nSee the code on screen.\nDone."),
                         ["Hello there.", "See the code on screen. Done."])

    def test_russian_speed_is_one_of_silero_steps(self):
        self.assertEqual([w.ru_rate(s) for s in (0.5, 0.9, 1.0, 1.05, 1.2, 2.0)],
                         ["x-slow", "slow", "medium", "medium", "fast", "x-fast"])

    def test_british_voices_use_the_british_phonemes(self):
        self.assertEqual(w.kokoro_lang("bf_emma"), "en-gb")
        self.assertEqual(w.kokoro_lang("af_heart"), "en-us")


class Recorder:
    """The queue's send and broadcast, and the pieces played, in order."""

    def __init__(self):
        self.lock = threading.Lock()
        self.done = {}
        self.events = []
        self.played = []

    def send(self, conn, msg):
        with self.lock:
            self.done[msg["id"]] = msg

    def broadcast(self, msg):
        with self.lock:
            self.events.append(msg)

    def log(self, entry):
        with self.lock:
            self.played.append((entry["id"], entry["piece"]))

    def result(self, id):
        until(lambda: id in self.done, f"an answer for {id}")
        return self.done[id]["result"]


def say(id, text="Hello there.", kind="reply", tab="t1", **kw):
    msg = {"id": id, "kind": kind, "text": text, "lang": "en", "voice": "af_heart", "speed": 1.0}
    if tab is not None:
        msg["tabId"] = tab
    msg.update(kw)
    return msg


class QueueRules(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.rec = Recorder()
        self.clock = [0.0]
        self.voice = w.FakeVoice(0.02, self.tmp.name)
        self.q = w.Queue(self.voice, w.Player([]), self.rec.send, self.rec.broadcast, max_age=60.0,
                         clock=lambda: self.clock[0] + time.monotonic(), fake_log=self.rec.log)
        self.thread = threading.Thread(target=self.q.run, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.q.close()
        self.thread.join(2)
        self.tmp.cleanup()

    def test_a_reply_is_played_piece_by_piece(self):
        self.q.say(say("a", "One. Two. Three."), None)
        self.assertEqual(self.rec.result("a"), "played")
        self.assertEqual(self.rec.played, [("a", "One."), ("a", "Two. Three.")])
        playing = [(e["id"], e["playing"]) for e in self.rec.events]
        self.assertEqual(playing, [("a", True), ("a", False)])

    def test_the_same_key_twice_plays_once(self):
        self.q.say(say("a", "Mail from Anna.", kind="inbox", tab=None, key="k1"), None)
        self.q.say(say("b", "Mail from Anna.", kind="inbox", tab=None, key="k1"), None)
        self.assertEqual(self.rec.result("b"), "duplicate")
        self.assertEqual(self.rec.result("a"), "played")
        self.assertEqual([p for p in self.rec.played if p[0] == "b"], [])

    def test_a_newer_reply_replaces_the_one_playing_in_that_tab(self):
        self.q.say(say("a", " ".join(["Word."] * 200)), None)
        until(lambda: self.rec.played, "the first piece")
        self.q.say(say("b", "Newer."), None)
        self.assertEqual(self.rec.result("a"), "replaced")
        self.assertEqual(self.rec.result("b"), "played")

    def test_a_reply_of_another_tab_waits_its_turn(self):
        self.q.say(say("a", "One. Two."), None)
        self.q.say(say("b", "Other tab.", tab="t2"), None)
        self.assertEqual(self.rec.result("b"), "played")
        self.assertEqual(self.rec.result("a"), "played")
        self.assertEqual([p[0] for p in self.rec.played], ["a", "a", "b"])

    def test_an_older_stamp_is_dropped(self):
        self.q.say(say("new", "Newest.", stamp=20), None)
        self.q.say(say("old", "Stale.", stamp=10), None)
        self.assertEqual(self.rec.result("old"), "dropped")
        self.assertEqual(self.rec.result("new"), "played")

    def test_stop_tab_stops_only_that_tabs_reply(self):
        self.q.say(say("a", " ".join(["Word."] * 200)), None)
        self.q.say(say("b", "Second tab.", tab="t2"), None)
        until(lambda: self.rec.played, "the first piece")
        self.q.stop(tab="t1")
        self.assertEqual(self.rec.result("a"), "stopped")
        self.assertEqual(self.rec.result("b"), "played")

    def test_stop_everything_takes_the_queue_too(self):
        self.q.say(say("a", " ".join(["Word."] * 200)), None)
        self.q.say(say("b", "Waiting.", tab="t2"), None)
        self.q.say(say("c", "Meeting.", kind="calendar", tab=None, key="m1"), None)
        until(lambda: self.rec.played, "the first piece")
        self.q.stop()
        self.assertEqual({self.rec.result(i) for i in "abc"}, {"stopped"})

    def test_an_announcement_cuts_in_after_the_current_piece_then_the_reply_goes_on(self):
        self.q.say(say("a", "First piece. " + " ".join(["Then more words."] * 6)), None)
        until(lambda: self.rec.played, "the first piece")
        self.q.say(say("m", "Standup in 2 minutes.", kind="calendar", tab=None, key="m1"), None)
        self.assertEqual(self.rec.result("a"), "played")
        order = [p[0] for p in self.rec.played]
        self.assertIn("m", order)
        self.assertLess(order.index("a"), order.index("m"))
        self.assertGreater(len(order) - 1 - order[::-1].index("a"), order.index("m"), order)

    def test_a_reply_arriving_during_an_announcement_waits_for_it(self):
        self.q.say(say("m", " ".join(["Meeting words."] * 20), kind="calendar", tab=None, key="m1"), None)
        until(lambda: self.rec.played, "the announcement")
        self.q.say(say("a", "A reply."), None)
        self.assertEqual(self.rec.result("m"), "played")
        self.assertEqual(self.rec.result("a"), "played")
        self.assertEqual(self.rec.played[-1][0], "a")

    def test_an_announcement_waiting_over_the_max_age_is_dropped(self):
        self.q.say(say("a", " ".join(["Word."] * 100)), None)
        until(lambda: self.rec.played, "the first piece")
        with self.q.cv:  # queued, then the clock moves on 61 s before its turn comes
            self.q.waiting.append(w.Item(say("i", "Mail.", kind="inbox", tab=None, key="k"), None,
                                         self.clock[0] + time.monotonic() - 61))
        self.assertEqual(self.rec.result("i"), "dropped")
        self.q.stop()

    def test_a_sample_replaces_whatever_plays_with_no_resume(self):
        self.q.say(say("a", " ".join(["Word."] * 200)), None)
        until(lambda: self.rec.played, "the first piece")
        self.q.say({"id": "s", "kind": "sample", "text": "", "lang": "en", "voice": "bf_emma", "speed": 1.0}, None)
        self.assertEqual(self.rec.result("a"), "replaced")
        self.assertEqual(self.rec.result("s"), "played")
        self.assertIn(("s", "Hello."), self.rec.played)

    def test_a_piece_the_voice_cannot_say_is_skipped_never_the_rest(self):
        self.q.say(say("a", "One. UNSAYABLE here. Three."), None)
        self.assertEqual(self.rec.result("a"), "played")
        self.assertNotIn("UNSAYABLE", " ".join(p[1] for p in self.rec.played))

    def test_nothing_sayable_fails_with_a_reason(self):
        self.q.say(say("a", "UNSAYABLE."), None)
        self.assertEqual(self.rec.result("a"), "failed")
        self.assertIn("could not say", self.rec.done["a"]["reason"])

    def test_russian_without_its_voices_fails_with_a_reason(self):
        self.voice.ru_on = False
        self.q.say(say("a", "Привет.", lang="ru", voice="xenia"), None)
        self.assertEqual(self.rec.result("a"), "failed")
        self.assertIn("Russian", self.rec.done["a"]["reason"])


class Checks(unittest.TestCase):
    def test_onnxruntime_telemetry_is_off_before_any_voice_loads(self):
        self.assertEqual(os.environ.get("ORT_DISABLE_TELEMETRY"), "1")

    def test_bad_messages_are_refused(self):
        ok = say("a")
        self.assertIsNone(w.valid_say(ok))
        for bad in ({"id": ""}, {"kind": "shell"}, {"lang": "de"}, {"voice": "../x"}, {"speed": 9},
                    {"speed": True}, {"text": " "}, {"text": "x" * (w.MAX_TEXT + 1)}, {"key": 3}, {"stamp": "1"}):
            self.assertIsNotNone(w.valid_say({**ok, **bad}), bad)


class Process(unittest.TestCase):
    """The real process: the lock, the socket, two clients, quit."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="sw-", dir="/tmp" if os.path.isdir("/tmp") else None)
        self.run_dir = os.path.join(self.tmp, "run")
        os.makedirs(self.run_dir, mode=0o700)
        self.sock = os.path.join(self.run_dir, "s.sock")
        self.log = os.path.join(self.tmp, "played.jsonl")
        self.procs = []
        self.socks = []

    def tearDown(self):
        for s in self.socks:
            s.close()
        for p in self.procs:
            if p.poll() is None:
                p.kill()
            p.wait(5)
            for pipe in (p.stdin, p.stdout, p.stderr):
                try:
                    pipe.close()
                except OSError:
                    pass
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def start(self):
        p = subprocess.Popen([sys.executable, "-I", "-B", str(HERE / "speak_worker.py"), "--run", self.run_dir,
                              "--socket", self.sock, "--models", self.tmp, "--fake-voice", "0.01",
                              "--fake-log", self.log], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE)
        self.procs.append(p)
        return p

    def client(self):
        end = time.monotonic() + DEADLINE
        while True:  # a killed worker's socket file stays until the next worker takes it over: retry, as a host does
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(DEADLINE)
            try:
                s.connect(self.sock)
                break
            except (FileNotFoundError, ConnectionRefusedError):
                s.close()
                if time.monotonic() > end:
                    raise
                time.sleep(0.01)
        f = s.makefile("rwb")
        self.socks += [f, s]
        f.write(b'{"op":"hello","protocol":1}\n')
        f.flush()
        hello = json.loads(f.readline())
        self.assertEqual(hello["protocol"], w.PROTOCOL)
        return s, f

    def read_until(self, f, cond):
        while True:
            msg = json.loads(f.readline())
            if cond(msg):
                return msg

    def test_a_second_worker_exits_locked_and_both_clients_share_the_first(self):
        first = self.start()
        _, a = self.client()
        second = self.start()
        self.assertEqual(second.wait(DEADLINE), w.EXIT_LOCKED)
        _, b = self.client()
        for f, id in ((a, "x"), (b, "y")):
            f.write((json.dumps({"op": "say", **say(id, "Same mail.", kind="inbox", tab=None, key="k1")}) + "\n").encode())
            f.flush()
        got = {self.read_until(a, lambda m: m.get("op") == "done")["result"],
               self.read_until(b, lambda m: m.get("op") == "done")["result"]}
        self.assertEqual(got, {"played", "duplicate"})
        self.assertEqual(first.poll(), None)
        a.write(b'{"op":"quit"}\n')
        a.flush()
        self.assertEqual(first.wait(DEADLINE), 0)
        self.assertFalse(os.path.exists(self.sock))

    def test_a_killed_workers_socket_is_taken_over_by_the_next(self):
        first = self.start()
        self.client()
        first.kill()
        first.wait(DEADLINE)
        self.assertTrue(os.path.exists(self.sock))  # left behind, as after a SIGKILL
        self.start()
        _, f = self.client()
        f.write((json.dumps({"op": "say", **say("z", "Hello.")}) + "\n").encode())
        f.flush()
        self.assertEqual(self.read_until(f, lambda m: m.get("op") == "done")["result"], "played")

    def test_stdin_closing_ends_the_worker(self):
        p = self.start()
        self.client()
        p.stdin.close()
        self.assertEqual(p.wait(DEADLINE), 0)

    def test_the_socket_is_private(self):
        self.start()
        self.client()
        self.assertEqual(os.stat(self.sock).st_mode & 0o077, 0)


if __name__ == "__main__":
    unittest.main()
