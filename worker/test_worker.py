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
        self.assertEqual(w.kokoro_lang("bf_emma", "en"), "en-gb")
        self.assertEqual(w.kokoro_lang("af_heart", "en"), "en-us")


class Recorder:
    """The queue's send and broadcast, and the pieces played, in order."""

    def __init__(self):
        self.lock = threading.Lock()
        self.done = {}
        self.events = []
        self.played = []
        self.full = []
        self.starved = []  # (id, starved) reports to the host, in order

    def send(self, conn, msg):
        with self.lock:
            if msg.get("op") == "starved":
                self.starved.append((msg["id"], msg["starved"]))
            else:
                self.done[msg["id"]] = msg

    def broadcast(self, msg):
        with self.lock:
            self.events.append(msg)

    def log(self, entry):
        with self.lock:
            self.played.append((entry["id"], entry["piece"]))
            self.full.append({k: entry[k] for k in ("lang", "voice", "speed")})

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
        edges = [(e["id"], e["playing"]) for e in self.rec.events if e["op"] == "playing" and "piece" not in e]
        self.assertEqual(edges, [("a", True), ("a", False)])
        progress = [(e["piece"], e["pieces"]) for e in self.rec.events if e["op"] == "playing" and "piece" in e]
        self.assertEqual(progress, [(1, 2), (2, 2)])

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


class StreamQueue:
    """A queue for streamed replies, with the host's connection and the event log (a mixin of the two cases below)."""

    stream_idle = 30.0

    def setUp(self):
        stream_idle = self.stream_idle
        self.tmp = tempfile.TemporaryDirectory()
        self.rec = Recorder()
        self.events = []
        self.conn = object()  # the host that said it: only it may append or end

        def log(ev, item=None, **extra):
            self.events.append((ev, item.id if item else None, extra))

        self.q = w.Queue(w.FakeVoice(0.02, self.tmp.name), w.Player([]), self.rec.send, self.rec.broadcast,
                         fake_log=self.rec.log, log=log, stream_idle=stream_idle)
        self.thread = threading.Thread(target=self.q.run, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.q.close()
        self.thread.join(2)
        self.tmp.cleanup()

    def open(self, id="a", text="One.", tab="t1"):
        self.q.say(say(id, text, tab=tab, stream=True), self.conn)
        until(lambda: any(p[0] == id for p in self.rec.played), "the first piece of " + id)

    def said(self, id="a"):
        return [p[1] for p in self.rec.played if p[0] == id]


class Streams(StreamQueue, unittest.TestCase):
    """A reply whose translation is still being written: say with stream, then append and end from the same host."""

    def test_an_open_item_plays_appended_text_in_order_then_ends(self):
        self.open("a", "One is first.")
        self.q.append("a", "Two is next. Three is third.", self.conn)
        self.q.append("a", "Four is last.", self.conn)
        self.q.end("a", self.conn)
        self.assertEqual(self.rec.result("a"), "played")
        self.assertEqual(" ".join(self.said()), "One is first. Two is next. Three is third. Four is last.")
        self.assertEqual(self.said()[0], "One is first.")
        ends = [e for e in self.events if e[0] == "stream-end"]
        self.assertEqual(ends, [("stream-end", "a", {"reason": "end", "appends": 2})])

    def test_it_waits_for_more_text_without_holding_the_lock(self):
        self.open("a", "One.")
        time.sleep(0.3)  # said all it has: waiting
        self.assertNotIn("a", self.rec.done)
        self.assertTrue(self.q.cv.acquire(timeout=0.5), "the queue's lock is free while the item waits")
        self.q.cv.release()
        self.q.append("a", "Two.", self.conn)
        until(lambda: "Two." in self.said(), "the appended piece")
        self.assertNotIn("a", self.rec.done)
        self.q.end("a", self.conn)
        self.assertEqual(self.rec.result("a"), "played")
        self.assertEqual(self.said(), ["One.", "Two."])

    def test_the_host_hears_when_the_voice_is_starved_and_when_it_is_fed(self):
        self.open("a", "One.")
        until(lambda: self.rec.starved == [("a", True)], "a starved report")
        self.q.append("a", "Two.", self.conn)
        until(lambda: "Two." in self.said(), "the appended piece")
        until(lambda: self.rec.starved[:2] == [("a", True), ("a", False)], "a fed report")
        until(lambda: len(self.rec.starved) == 3, "starved again after Two.")
        self.q.end("a", self.conn)
        self.assertEqual(self.rec.result("a"), "played")
        self.assertEqual(self.rec.starved, [("a", True), ("a", False), ("a", True), ("a", False)])

    def test_no_starved_report_between_pieces_while_text_is_queued(self):
        self.q.say(say("a", "One is first. " + " ".join(["Two goes on and on."] * 30), stream=True), self.conn)
        until(lambda: len(self.said()) >= 2, "two pieces said")
        until(lambda: self.rec.starved, "starved once all of it was said")
        self.assertEqual(self.rec.starved, [("a", True)], "starved only after the last piece, never between two")
        self.q.end("a", self.conn)
        self.assertEqual(self.rec.result("a"), "played")

    def test_a_starved_report_is_checked_under_the_lock_against_text_that_just_came(self):
        # The play thread sees the next piece waiting for text, then text is appended before its report goes: the
        # report must not go (the voice is about to have text).
        entered, appended = threading.Event(), threading.Event()
        real = self.q._starve

        def late(*a, **k):
            if not entered.is_set():
                entered.set()
                appended.wait(2)
            return real(*a, **k)

        self.q._starve = late
        self.open("a", "One.")
        self.assertTrue(entered.wait(2), "the play thread went to report")
        self.q.append("a", "Two.", self.conn)
        appended.set()
        until(lambda: "Two." in self.said(), "the appended piece")
        self.assertNotIn(("a", True), self.rec.starved[:1], self.rec.starved)
        self.q.end("a", self.conn)
        self.assertEqual(self.rec.result("a"), "played")

    def test_an_announcement_cutting_in_while_it_starves_takes_the_report_back_until_it_is_over(self):
        self.open("a", "One.")
        until(lambda: self.rec.starved == [("a", True)], "starved")
        self.q.say(say("m", "Mail from Anna.", kind="inbox", tab=None, key="k1"), None)
        self.assertEqual(self.rec.result("m"), "played")
        until(lambda: len(self.rec.starved) >= 3, "starved again after the announcement")
        self.assertEqual(self.rec.starved[:3], [("a", True), ("a", False), ("a", True)])
        self.q.end("a", self.conn)
        self.assertEqual(self.rec.result("a"), "played")

    def test_a_player_failure_ends_the_open_item_and_leaves_no_thread_waiting_for_text(self):
        class Failing(w.Player):
            def play(self, path, cancelled, item):
                return "the player failed"

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        rec = Recorder()
        q = w.Queue(w.FakeVoice(0.01, tmp.name), Failing([]), rec.send, rec.broadcast, stream_idle=30.0)
        t = threading.Thread(target=q.run, daemon=True)
        t.start()
        self.addCleanup(lambda: (q.close(), t.join(2)))
        before = set(threading.enumerate())
        q.say(say("x", "One.", stream=True), self.conn)
        self.assertEqual(rec.result("x"), "failed")
        until(lambda: not [th for th in threading.enumerate() if th not in before and th.is_alive()], "its threads gone")

    def test_a_reply_never_streamed_gets_no_starved_report(self):
        self.q.say(say("w", "One. Two."), self.conn)
        self.assertEqual(self.rec.result("w"), "played")
        self.assertEqual(self.rec.starved, [])

    def test_end_with_nothing_more(self):
        self.q.say(say("a", "Only one. And a second.", stream=True), self.conn)
        self.q.end("a", self.conn)
        self.assertEqual(self.rec.result("a"), "played")
        self.assertEqual(self.said(), ["Only one.", "And a second."])

    def test_stop_while_it_waits_ends_it_at_once(self):
        self.open("a", "One.")
        time.sleep(0.2)
        t0 = time.monotonic()
        self.q.stop(tab="t1")
        self.assertEqual(self.rec.result("a"), "stopped")
        self.assertLess(time.monotonic() - t0, 1.0)
        self.q.append("a", "Too late.", self.conn)  # taken by nobody
        time.sleep(0.1)
        self.assertEqual(self.said(), ["One."])

    def test_a_newer_reply_of_the_tab_replaces_it_while_it_waits(self):
        self.open("a", "One.")
        time.sleep(0.2)
        self.q.say(say("b", "Newer."), self.conn)
        self.assertEqual(self.rec.result("a"), "replaced")
        self.assertEqual(self.rec.result("b"), "played")

    def test_close_while_it_waits(self):
        self.open("a", "One.")
        time.sleep(0.2)
        self.q.close()
        self.assertEqual(self.rec.result("a"), "stopped")

    def test_an_announcement_cuts_in_while_it_waits_then_the_reply_goes_on(self):
        self.open("a", "One.")
        self.q.say(say("m", "Mail from Anna.", kind="inbox", tab=None, key="k1"), None)
        self.assertEqual(self.rec.result("m"), "played")
        self.assertNotIn("a", self.rec.done)
        self.q.append("a", "Two.", self.conn)
        self.q.end("a", self.conn)
        self.assertEqual(self.rec.result("a"), "played")
        self.assertEqual([p[1] for p in self.rec.played], ["One.", "Mail from Anna.", "Two."])

    def test_only_its_own_host_appends_and_only_while_open(self):
        self.open("a", "One.")
        self.q.append("a", "From another window.", object())
        self.q.end("a", object())
        time.sleep(0.2)
        self.assertNotIn("a", self.rec.done)
        self.q.end("a", self.conn)
        self.assertEqual(self.rec.result("a"), "played")
        self.q.append("a", "After the end.", self.conn)
        time.sleep(0.1)
        self.assertEqual(self.said(), ["One."])

    def test_its_host_going_ends_it(self):
        self.open("a", "One.")
        self.q.conn_gone(self.conn)
        self.assertEqual(self.rec.result("a"), "played")
        self.assertIn(("stream-end", "a", {"reason": "the host went", "appends": 0}), self.events)

    def test_recent_lists_the_whole_text_and_repeat_says_it_all(self):
        self.open("a", "One.")
        self.q.append("a", "Two.", self.conn)
        self.q.end("a", self.conn)
        self.assertEqual(self.rec.result("a"), "played")
        row = self.q.recent_message()["list"][0]
        self.assertEqual((row["id"], row["text"]), ("a", "One. Two."))
        self.q.repeat("r1", "a", None)
        self.assertEqual(self.rec.result("r1"), "played")
        self.assertEqual(self.said(), ["One.", "Two.", "One.", "Two."])

    def test_a_stream_is_a_reply_only(self):
        self.assertEqual(w.valid_say(say("x", "Mail.", kind="inbox", tab=None, stream=True)), "bad stream")
        self.assertEqual(w.valid_say(say("x", "One.", stream="yes")), "bad stream")
        self.assertIsNone(w.valid_say(say("x", "One.", stream=True)))
        self.assertIsNone(w.valid_say(say("x", "One.", stream=False)))


class StreamIdle(StreamQueue, unittest.TestCase):
    stream_idle = 0.6

    def test_an_open_item_with_no_text_for_the_idle_bound_ends_itself(self):
        t0 = time.monotonic()
        self.open("a", "One.")
        self.assertEqual(self.rec.result("a"), "played")
        self.assertGreaterEqual(time.monotonic() - t0, 0.6)
        end = [e for e in self.events if e[0] == "stream-end"]
        self.assertEqual(end, [("stream-end", "a", {"reason": "no text from the host for 0.6 s", "appends": 0})])
        self.assertEqual(self.said(), ["One."])

    def test_a_slow_host_while_the_voice_is_still_busy_is_not_cut(self):
        # 40 words play for about 0.8 s; the next text comes 1 s after the say, past the 0.6 s bound but while the
        # voice still had text: the bound counts only while the voice is starved.
        self.open("a", " ".join(["Word."] * 40))
        time.sleep(0.9)
        self.q.append("a", "Late.", self.conn)
        self.q.end("a", self.conn)
        self.assertEqual(self.rec.result("a"), "played")
        self.assertEqual(self.said()[-1], "Late.")
        self.assertEqual([e for e in self.events if e[0] == "stream-end"][0][2]["reason"], "end")

    def test_each_append_restarts_the_idle_clock(self):
        self.open("a", "One.")
        for word in ("Two.", "Three.", "Four."):  # 0.75 s in all, past the 0.6 s bound, each well inside it
            time.sleep(0.25)
            self.q.append("a", word, self.conn)
        self.assertEqual(self.rec.result("a"), "played")
        self.assertEqual(self.said(), ["One.", "Two.", "Three.", "Four."])


class Autopilot(unittest.TestCase):
    """An announcement about the tab Autopilot opened: ordered like the others, tied to that tab for the panel only."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.rec = Recorder()
        self.clock = [0.0]
        self.q = w.Queue(w.FakeVoice(0.02, self.tmp.name), w.Player([]), self.rec.send, self.rec.broadcast,
                         max_age=60.0, clock=lambda: self.clock[0] + time.monotonic(), fake_log=self.rec.log)
        self.thread = threading.Thread(target=self.q.run, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.q.close()
        self.thread.join(2)
        self.tmp.cleanup()

    def ap(self, id, tab="t9", key="ap:run1"):
        return say(id, "Autopilot is on it: Fix the login page.", kind="autopilot", tab=tab, key=key)

    def test_it_cuts_into_a_reply_after_the_current_piece_then_the_reply_goes_on(self):
        self.q.say(say("r", "First piece. " + " ".join(f"Sentence {i} here." for i in range(30)), tab="t1"), None)
        until(lambda: self.rec.played, "the reply's first piece")
        self.q.say(self.ap("a"), None)
        self.assertEqual(self.rec.result("a"), "played")
        self.assertEqual(self.rec.result("r"), "played")
        ids = [p[0] for p in self.rec.played]
        self.assertEqual(ids[0], "r")
        self.assertIn("a", ids)
        self.assertIn("r", ids[ids.index("a"):])  # the reply goes on after it

    def test_a_reply_of_that_tab_and_a_stop_by_that_tab_leave_it(self):
        self.q.say(say("long", " ".join(["Word."] * 200), tab="t1"), None)
        until(lambda: self.rec.played, "something playing")
        self.q.say(self.ap("a", tab="t9"), None)
        self.q.say(say("r9", "The new tab's reply.", tab="t9"), None)
        self.q.stop(tab="t9")  # the tab Autopilot opened starts its turn
        self.assertEqual(self.rec.result("r9"), "stopped")
        self.q.stop(tab="t1")
        self.assertEqual(self.rec.result("long"), "stopped")
        self.assertEqual(self.rec.result("a"), "played")
        self.q.say(self.ap("b", key="ap:run2"), None)
        self.q.stop(tab="t9", kind="autopilot")
        self.assertEqual(self.rec.result("b"), "stopped")

    def test_queued_past_the_max_age_it_is_dropped_and_a_key_is_said_once(self):
        self.q.say(say("long", " ".join(["Word."] * 200), tab="t1"), None)
        until(lambda: self.rec.played, "something playing")
        self.clock[0] = -120.0  # queued two minutes ago by this clock
        self.q.say(self.ap("old", key="ap:old"), None)
        self.clock[0] = 0.0
        self.q.stop(tab="t1")
        self.assertEqual(self.rec.result("old"), "dropped")
        self.q.say(self.ap("a"), None)
        self.q.say(self.ap("dup"), None)
        self.assertEqual(self.rec.result("dup"), "duplicate")
        self.assertEqual(self.rec.result("a"), "played")

    def test_it_is_listed_with_its_tab(self):
        self.q.say(self.ap("a"), None)
        self.rec.result("a")
        until(lambda: [e["list"] for e in self.rec.events if e["op"] == "recent"][-1][0].get("result"), "settled")
        row = [e["list"] for e in self.rec.events if e["op"] == "recent"][-1][0]
        self.assertEqual((row["id"], row["kind"], row["tabId"], row["result"]), ("a", "autopilot", "t9", "played"))


class Recent(unittest.TestCase):
    """The Recent panel's list, Repeat, Stop of one item, the progress and the event log."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.rec = Recorder()
        self.voice = w.FakeVoice(0.01, self.tmp.name, ru=True)
        self.logpath = os.path.join(self.tmp.name, "speak.log")
        self.events = w.EventLog(self.logpath)
        self.q = w.Queue(self.voice, w.Player([]), self.rec.send, self.rec.broadcast, max_age=60.0,
                         fake_log=self.rec.log, log=self.events, wall=lambda: 1000.0)
        self.thread = threading.Thread(target=self.q.run, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.q.close()
        self.thread.join(2)
        self.tmp.cleanup()

    def last_list(self):
        lists = [e["list"] for e in self.rec.events if e["op"] == "recent"]
        return lists[-1] if lists else []

    def test_what_played_is_listed_newest_first_with_its_text_and_label(self):
        self.q.say(say("a", "First reply.", label="Reply one"), None)
        self.rec.result("a")
        self.q.say(say("b", "Mail from Anna.", kind="inbox", tab=None, key="k1", label="Mail"), None)
        self.rec.result("b")
        until(lambda: [r["id"] for r in self.last_list()] == ["b", "a"] and self.last_list()[1].get("result"))
        a = self.last_list()[1]
        self.assertEqual((a["text"], a["label"], a["lang"], a["kind"], a["tabId"], a["at"], a["result"]),
                         ("First reply.", "Reply one", "en", "reply", "t1", 1000000, "played"))
        # voice and speed go to the hosts too: they keep the rows through a worker restart and seed the next worker.
        self.assertEqual((a["voice"], a["speed"]), ("af_heart", 1.0))

    def test_at_most_twenty_the_oldest_goes(self):
        for i in range(21):
            self.q.say(say(f"r{i}", f"Reply {i}.", tab=f"t{i}"), None)
        self.rec.result("r20")
        until(lambda: len(self.last_list()) == 20 and self.last_list()[0]["id"] == "r20")
        self.assertNotIn("r0", [r["id"] for r in self.last_list()])

    def test_dropped_duplicate_and_sample_are_not_listed_a_stopped_one_is(self):
        self.q.say(say("a", "Mail.", kind="inbox", tab=None, key="k"), None)
        self.q.say(say("dup", "Mail.", kind="inbox", tab=None, key="k"), None)
        self.assertEqual(self.rec.result("dup"), "duplicate")
        self.rec.result("a")
        self.q.say(say("s", "", kind="sample", tab=None), None)
        self.rec.result("s")
        self.q.say(say("long", " ".join(["Word."] * 200)), None)
        until(lambda: any(p[0] == "long" for p in self.rec.played))
        self.q.stop(id="long")
        self.assertEqual(self.rec.result("long"), "stopped")
        until(lambda: [(r["id"], r.get("result")) for r in self.last_list()] == [("long", "stopped"), ("a", "played")])

    def test_repeat_plays_the_same_text_voice_lang_and_speed_and_is_never_deduped(self):
        self.q.say(say("m", "Privet.", kind="inbox", tab=None, key="mail:1", lang="ru", voice="xenia", speed=1.2), None)
        self.rec.result("m")
        first = [p for p in self.rec.played if p[0] == "m"]
        self.q.repeat("rep1", "m", None)
        self.assertEqual(self.rec.result("rep1"), "played")
        self.q.repeat("rep2", "m", None)
        self.assertEqual(self.rec.result("rep2"), "played")
        self.assertEqual([p for p in self.rec.played if p[0] == "m"], first * 3)
        self.assertEqual(self.rec.full[-1], {"lang": "ru", "voice": "xenia", "speed": 1.2})
        self.assertEqual([r["id"] for r in self.last_list()], ["m"])  # still one row

    def test_repeat_of_an_unknown_row_fails(self):
        self.q.repeat("rep", "nope", None)
        self.assertEqual(self.rec.result("rep"), "failed")

    def test_stop_of_one_id_leaves_the_queue(self):
        self.q.say(say("long", " ".join(["Word."] * 200), tab="t1"), None)
        self.q.say(say("next", "Next one.", tab="t2"), None)
        until(lambda: any(p[0] == "long" for p in self.rec.played))
        self.q.stop(id="long")
        self.assertEqual(self.rec.result("long"), "stopped")
        self.assertEqual(self.rec.result("next"), "played")

    def test_progress_counts_pieces_and_the_time_left_goes_down(self):
        text = "Start. " + " ".join(f"Sentence {i} is a little longer than that." for i in range(30))
        self.q.say(say("a", text), None)
        self.rec.result("a")
        prog = [e for e in self.rec.events if e["op"] == "playing" and "piece" in e]
        self.assertGreater(len(prog), 2)
        self.assertEqual([e["piece"] for e in prog], list(range(1, len(prog) + 1)))
        self.assertTrue(all(e["pieces"] == len(prog) for e in prog))
        # From the second piece on: the first estimate rests on one short sentence's pace alone.
        lefts = [e["leftMs"] for e in prog][1:]
        self.assertEqual(lefts, sorted(lefts, reverse=True))

    def test_the_log_names_items_but_never_holds_their_text_or_label(self):
        marker = "Zebra-marker phrase seven"
        self.q.say(say("a", f"{marker}. And more.", label=f"{marker} label"), None)
        self.rec.result("a")
        self.q.say(say("dup", "x.", kind="inbox", tab=None, key="k"), None)
        self.q.say(say("dup2", "x.", kind="inbox", tab=None, key="k"), None)
        self.rec.result("dup2")
        self.q.repeat("r", "a", None)
        self.rec.result("r")
        raw = Path(self.logpath).read_text(encoding="utf-8")
        self.assertNotIn("Zebra", raw)
        evs = [json.loads(line) for line in raw.splitlines()]
        self.assertEqual([e["ev"] for e in evs if e.get("id") == "a" and not e.get("repeat")],
                         ["say", "queued", "play-start", "play-end"])
        self.assertTrue(any(e["ev"] == "dropped" and e.get("reason") == "duplicate" for e in evs))
        self.assertTrue(any(e.get("rid") == "r" and e["ev"] == "play-end" for e in evs))
        a = next(e for e in evs if e.get("id") == "a")
        self.assertEqual(a["len"], len(f"{marker}. And more."))
        self.assertNotIn("hash", a)  # no hash of the text: it could confirm a guessed text
        d = next(e for e in evs if e.get("id") == "dup")
        self.assertNotIn("key", d)
        self.assertEqual(d["keyHash"], w.hashlib.sha256(b"k").hexdigest()[:16])

    def test_the_log_is_capped_with_one_old_file(self):
        log = w.EventLog(self.logpath + "2")
        old = w.EventLog.CAP
        w.EventLog.CAP = 2000
        try:
            for i in range(200):
                log("restart", n=i)
        finally:
            w.EventLog.CAP = old
        self.assertLessEqual(os.path.getsize(self.logpath + "2"), 2000)
        self.assertTrue(os.path.exists(self.logpath + "2.1"))
        self.assertFalse(os.path.exists(self.logpath + "2.2"))


class Deadlines(unittest.TestCase):
    """A hung voice or player fails its item; the app-wide queue goes on."""

    def run_queue(self, player, **kw):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        rec = Recorder()
        q = w.Queue(w.FakeVoice(0.01, tmp.name), player, rec.send, rec.broadcast, fake_log=rec.log, **kw)
        t = threading.Thread(target=q.run, daemon=True)
        t.start()
        self.addCleanup(lambda: (q.close(), t.join(2)))
        return q, rec

    def test_a_voice_that_never_returns_fails_the_item(self):
        q, rec = self.run_queue(w.Player([]), synth_timeout=0.3)
        q.say(say("a", "This piece HANGS forever."), None)
        q.say(say("b", "Next.", tab="t2"), None)
        self.assertEqual(rec.result("a"), "failed")
        self.assertEqual(rec.done["a"]["reason"], "the voice took too long")
        self.assertEqual(rec.result("b"), "played")

    def test_a_stop_while_the_next_piece_hangs_never_waits_for_it(self):
        q, rec = self.run_queue(w.Player([]))  # the app's 60 s per piece
        q.say(say("a", "First sentence of the reply is here and long enough to play a while. Then it HANGS."), None)
        until(lambda: rec.played, "the first piece playing")
        q.stop(id="a")
        self.assertEqual(rec.result("a"), "stopped")
        t0 = time.monotonic()
        q.say(say("b", "Next.", tab="t2"), None)
        self.assertEqual(rec.result("b"), "played")
        self.assertLess(time.monotonic() - t0, 1.5)

    def test_a_voice_load_that_timed_out_fails_later_items_at_once(self):
        with tempfile.TemporaryDirectory() as d:
            Path(d, "kokoro-v1.0.onnx").write_bytes(b"")
            v = w.Voices(d, False, d)  # never preloaded: the load never ends
            old = w.LOAD_TIMEOUT
            w.LOAD_TIMEOUT = 0.3
            try:
                t0 = time.monotonic()
                self.assertIn("did not load", v.unavailable("en"))
                self.assertGreaterEqual(time.monotonic() - t0, 0.3)
                t1 = time.monotonic()
                self.assertIn("did not load", v.unavailable("en"))
                self.assertLess(time.monotonic() - t1, 0.05)
                v.loaded["en"].set()  # it loaded after all: the voice works again
                self.assertIsNone(v.unavailable("en"))
            finally:
                w.LOAD_TIMEOUT = old

    def test_a_player_that_never_ends_is_killed_after_the_length_and_a_grace(self):
        hung = [sys.executable, "-c", "import time; time.sleep(60)", "{file}"]
        q, rec = self.run_queue(w.Player(hung, grace=0.3))
        t0 = time.monotonic()
        q.say(say("a", "One."), None)
        q.say(say("b", "Two.", tab="t2"), None)
        self.assertEqual(rec.result("a"), "failed")
        self.assertIn("did not finish", rec.done["a"]["reason"])
        self.assertEqual(rec.result("b"), "failed")  # the same player: it hangs again, and is killed again
        self.assertLess(time.monotonic() - t0, 4.0)


class Recording(unittest.TestCase):
    def test_a_recorder_writes_each_piece_and_logs_its_length_and_peak(self):
        with tempfile.TemporaryDirectory() as d:
            rec = Recorder()
            out = os.path.join(d, "rec")
            logpath = os.path.join(d, "speak.log")
            events = w.EventLog(logpath)
            q = w.Queue(w.FakeVoice(0.01, d), w.Player(["never-run", "{file}"], record=out, log=events),
                        rec.send, rec.broadcast, log=events)
            t = threading.Thread(target=q.run, daemon=True)
            t.start()
            try:
                q.say(say("a", "One. Two. Three."), None)
                self.assertEqual(rec.result("a"), "played")
            finally:
                q.close()
                t.join(2)
            files = sorted(os.listdir(out))
            self.assertEqual(len(files), 2)
            self.assertEqual(os.stat(out).st_mode & 0o777, 0o700)  # the text as audio: this user's only
            self.assertTrue(all(os.stat(os.path.join(out, f)).st_mode & 0o777 == 0o600 for f in files))
            self.assertTrue(all(f.endswith("-a.wav") for f in files))
            recs = [json.loads(l) for l in Path(logpath).read_text().splitlines() if '"recorded"' in l]
            self.assertEqual([r["file"] for r in recs], files)
            self.assertTrue(all(r["seconds"] > 0 and r["peak"] == 0.0 for r in recs))  # the fake voice is silence


class Languages(unittest.TestCase):
    def test_every_language_has_a_sample_and_kokoro_voices_keep_to_their_language(self):
        self.assertEqual(w.LANGS, ("en", "ru", "es", "fr", "it", "pt-br", "hi"))
        self.assertEqual(w.kokoro_lang("ef_dora", "es"), "es")
        self.assertEqual(w.kokoro_lang("ff_siwis", "fr"), "fr-fr")
        self.assertEqual(w.kokoro_lang("pm_alex", "pt-br"), "pt-br")
        self.assertEqual(w.kokoro_lang("hm_psi", "hi"), "hi")
        self.assertEqual(w.kokoro_lang("bm_george", "en"), "en-gb")
        for voice, lang in (("ef_dora", "en"), ("af_heart", "es"), ("jf_alpha", "en"), ("zm_yunxi", "hi"),
                            ("xenia", "en"), ("e_dora", "es")):
            self.assertIsNone(w.kokoro_lang(voice, lang), (voice, lang))
        base = {"op": "say", "id": "a", "kind": "reply", "text": "Hola.", "speed": 1.0}
        self.assertIsNone(w.valid_say({**base, "lang": "es", "voice": "em_alex"}))
        self.assertIsNone(w.valid_say({**base, "lang": "ru", "voice": "xenia"}))
        self.assertEqual(w.valid_say({**base, "lang": "en", "voice": "em_alex"}), "bad voice")
        self.assertEqual(w.valid_say({**base, "lang": "de", "voice": "af_heart"}), "bad lang")

    def test_a_piece_past_full_scale_is_scaled_down_and_a_quiet_one_is_kept(self):
        try:
            import numpy as np
        except ImportError:
            self.skipTest("numpy is in the voice env only")
        loud = np.array([0.2, -1.17, 0.5], dtype=np.float32)
        out = w.fit_level(loud)
        self.assertAlmostEqual(float(abs(out).max()), 0.89, places=5)
        silero_like = np.array([0.99, -0.4], dtype=np.float32)
        self.assertAlmostEqual(float(abs(w.fit_level(silero_like)).max()), 0.89, places=5)
        quiet = np.array([0.2, -0.6], dtype=np.float32)
        self.assertIs(w.fit_level(quiet), quiet)
        self.assertEqual(len(w.fit_level(np.array([], dtype=np.float32))), 0)

    def test_hindi_text_splits_at_its_full_stop(self):
        d = "।"
        parts = w.pieces(f"पहला वाक्य{d} दूसरा वाक्य{d} तीसरा{d}")
        self.assertEqual(parts[0], f"पहला वाक्य{d}")
        self.assertEqual(len(parts), 2)

    def test_a_spanish_sample_is_said_with_its_own_text(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        rec = Recorder()
        q = w.Queue(w.FakeVoice(0.01, tmp.name, ru=False), w.Player([]), rec.send, rec.broadcast, fake_log=rec.log)
        t = threading.Thread(target=q.run, daemon=True)
        t.start()
        self.addCleanup(lambda: (q.close(), t.join(2)))
        q.say(say("s", "", kind="sample", tab=None, lang="es", voice="ef_dora"), None)
        self.assertEqual(rec.result("s"), "played")
        self.assertEqual(" ".join(p for i, p in rec.played if i == "s"), w.SAMPLE_TEXT["es"])
        self.assertEqual(rec.full[0]["lang"], "es")


class StopAtAPieceEnd(unittest.TestCase):
    def test_a_stop_as_a_piece_ends_starts_no_further_piece(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        rec = Recorder()
        made = []

        class CountingVoice(w.FakeVoice):
            def synth(self, text, lang, voice, speed):
                made.append(text)
                return super().synth(text, lang, voice, speed)

        holder = {}

        class StopAtEnd(w.Player):
            def play(self, path, cancelled, item):
                time.sleep(0.15)  # the next piece is made meanwhile
                holder["q"].stop(id=item.id)  # the stop lands right as this piece ends
                return None

        q = w.Queue(CountingVoice(0.001, tmp.name), StopAtEnd([]), rec.send, rec.broadcast, fake_log=rec.log)
        holder["q"] = q
        t = threading.Thread(target=q.run, daemon=True)
        t.start()
        self.addCleanup(lambda: (q.close(), t.join(2)))
        q.say(say("a", "One. " + " ".join(f"Sentence {i} is here and goes on a little." for i in range(40))), None)
        self.assertEqual(rec.result("a"), "stopped")
        time.sleep(0.2)
        self.assertEqual(len(made), 2, "the first piece and the one made while it played: none after the stop")


class Seed(unittest.TestCase):
    def queue(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        rec = Recorder()
        q = w.Queue(w.FakeVoice(0.001, tmp.name), w.Player([]), rec.send, rec.broadcast, fake_log=rec.log)
        t = threading.Thread(target=q.run, daemon=True)
        t.start()
        self.addCleanup(lambda: (q.close(), t.join(2)))
        return q, rec

    def row(self, id, **kw):
        r = {"id": id, "kind": "reply", "tabId": "t1", "label": "Reply", "text": "Said before.", "lang": "en",
             "voice": "bm_george", "speed": 1.1, "at": 1000, "result": "played"}
        r.update(kw)
        return r

    def test_the_first_seed_fills_an_empty_list_and_a_repeat_plays_it_with_its_voice(self):
        q, rec = self.queue()
        self.assertTrue(q.seed([w.seed_row(self.row("a"))]))
        self.assertFalse(q.seed([w.seed_row(self.row("b"))]), "the first seed wins")
        self.assertEqual([r["id"] for r in q.recent_message()["list"]], ["a"])
        self.assertEqual(q.recent_message()["list"][0]["voice"], "bm_george")
        q.repeat("r1", "a", None)
        until(lambda: rec.full, "the repeat played")
        self.assertEqual(rec.full[0], {"lang": "en", "voice": "bm_george", "speed": 1.1})

    def test_a_worker_that_said_something_keeps_its_own_list(self):
        q, rec = self.queue()
        q.say(say("own", "Mine."), None)
        self.assertEqual(rec.result("own"), "played")
        self.assertFalse(q.seed([w.seed_row(self.row("old"))]))
        self.assertEqual([r["id"] for r in q.recent_message()["list"]], ["own"])

    def test_seed_rows_are_checked_like_a_say(self):
        ok = self.row("a")
        self.assertIsNotNone(w.seed_row(ok))
        for bad in ({"kind": "sample"}, {"lang": "de"}, {"voice": "ef_dora"}, {"speed": 9}, {"at": "x"},
                    {"text": "x" * (w.RECENT_TEXT + 1)}, {"id": ""}, {"label": "x" * 500}):
            self.assertIsNone(w.seed_row({**ok, **bad}), bad)
        self.assertIsNone(w.seed_row({**ok, "result": "<b>"})["result"])
        self.assertIsNone(w.seed_row("not a row"))


class Bounds(unittest.TestCase):
    def test_a_sentence_with_no_full_stop_never_becomes_one_huge_piece(self):
        words = " ".join(f"word{i}" for i in range(5000))
        parts = w.pieces(words)
        self.assertGreater(len(parts), 50)
        self.assertTrue(all(0 < len(p) <= 320 for p in parts))
        self.assertEqual(" ".join(parts), words)  # nothing lost or doubled
        blob = "x" * 1000  # no space at all: cut hard
        self.assertEqual([len(p) for p in w.pieces(blob)], [320, 320, 320, 40])

    def test_stdin_is_drained_in_small_reads_and_never_kept(self):
        r, wfd = os.pipe()
        sizes = []
        real = os.read

        def spy(fd, n):
            sizes.append(n)
            return real(fd, n)

        def feed():
            for _ in range(64):
                os.write(wfd, b"\0" * 65536)
            os.close(wfd)

        t = threading.Thread(target=feed)
        t.start()
        old, w.os.read = w.os.read, spy
        try:
            w.drain(r)
        finally:
            w.os.read = old
            os.close(r)
            t.join(5)
        self.assertTrue(sizes and max(sizes) <= 65536)


class CheckSocket(unittest.TestCase):
    def test_the_install_check_binds_the_real_socket_name_first(self):
        import io
        from contextlib import redirect_stderr
        with tempfile.TemporaryDirectory(dir="/tmp") as d:
            run = os.path.join(d, "run")
            long_sock = os.path.join(d, "s" * (105 - len(d) - 1))  # 104 bytes: past the limit
            err = io.StringIO()
            with redirect_stderr(err):
                code = w.main(["--check", "--run", run, "--models", d, "--lang", "en", "--socket", long_sock])
            self.assertEqual(code, 1)
            self.assertIn("the voice socket cannot be made", err.getvalue())
            err = io.StringIO()
            with redirect_stderr(err):
                code = w.main(["--check", "--run", run, "--models", d, "--lang", "en", "--socket", os.path.join(d, "s.sock")])
            self.assertEqual(code, 1)  # no voice in this folder: the next step's failure, past the socket
            self.assertIn("English voice is not installed", err.getvalue())
            self.assertEqual([n for n in os.listdir(d) if n.startswith("s.sock")], [])  # nothing left behind


class Checks(unittest.TestCase):
    def test_onnxruntime_telemetry_is_off_before_any_voice_loads(self):
        self.assertEqual(os.environ.get("ORT_DISABLE_TELEMETRY"), "1")

    def test_bad_messages_are_refused(self):
        ok = say("a")
        self.assertIsNone(w.valid_say(ok))
        for bad in ({"id": ""}, {"kind": "shell"}, {"lang": "de"}, {"voice": "../x"}, {"speed": 9},
                    {"speed": True}, {"text": " "}, {"text": "x" * (w.MAX_TEXT + 1)}, {"key": 3}, {"stamp": "1"}):
            self.assertIsNotNone(w.valid_say({**ok, **bad}), bad)


class SlowReader(unittest.TestCase):
    def test_a_reader_past_the_cap_is_dropped_and_its_thread_ends(self):
        with tempfile.TemporaryDirectory() as d:
            q = None
            old = w.OUT_MAX
            w.OUT_MAX = 64 * 1024
            try:
                import types
                server = w.Server(types.SimpleNamespace(record=None), lambda send, broadcast: w.Queue(w.FakeVoice(0.01, d), w.Player([]), send, broadcast))
                q = server.queue
                ours, theirs = socket.socketpair()
                theirs.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
                conn = w.SocketConn(ours)
                reader = threading.Thread(target=server.serve_conn, args=(conn,), daemon=True)
                reader.start()
                theirs.sendall(json.dumps({"op": "hello", "protocol": w.PROTOCOL}).encode() + b"\n")
                until(lambda: conn.hello, "hello")
                for _ in range(40):  # never read by theirs
                    server.broadcast({"op": "recent", "list": [{"text": "x" * 4000}]})
                until(lambda: conn.dead, "dropped past the cap")
                reader.join(DEADLINE)
                self.assertFalse(reader.is_alive(), "the reader thread still blocked in recv")
                theirs.settimeout(DEADLINE)
                end = time.monotonic() + DEADLINE
                while theirs.recv(65536):  # what was sent before the drop, then the end
                    self.assertLess(time.monotonic(), end)
                theirs.close()
            finally:
                w.OUT_MAX = old
                if q:
                    q.close()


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

    def start(self, *extra):
        p = subprocess.Popen([sys.executable, "-I", "-B", str(HERE / "speak_worker.py"), "--run", self.run_dir,
                              "--socket", self.sock, "--models", self.tmp, "--fake-voice", "0.01",
                              "--fake-log", self.log, *extra], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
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
        f.write(json.dumps({"op": "hello", "protocol": w.PROTOCOL}).encode() + b"\n")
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

    def send(self, f, msg):
        f.write((json.dumps(msg) + "\n").encode())
        f.flush()

    def test_a_host_that_never_reads_stalls_nobody(self):
        self.start()
        stuck, _ = self.client()  # says hello, then never reads a byte
        stuck.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
        _, f = self.client()
        big = " ".join(["Word."] * 3000)  # each row about 18,000 characters: the list grows past 300 KB
        for i in range(20):
            self.send(f, {"op": "say", **say(f"r{i}", f"Reply {i}. {big}", tab=f"t{i}")})
            self.read_until(f, lambda m: m.get("op") == "playing" and m.get("id") == f"r{i}")
            self.send(f, {"op": "stop", "id": f"r{i}"})
            t0 = time.monotonic()
            done = self.read_until(f, lambda m: m.get("op") == "done" and m.get("id") == f"r{i}")
            self.assertEqual(done["result"], "stopped")
            self.assertLess(time.monotonic() - t0, 1.0, f"stop {i} landed late")

    def test_a_host_that_connects_mid_item_gets_the_list_and_the_progress(self):
        self.start()
        _, a = self.client()
        self.send(a, {"op": "say", **say("long", "Start. " + " ".join(f"Sentence {i} here." for i in range(60)))})
        self.read_until(a, lambda m: m.get("op") == "playing" and m.get("piece", 0) >= 2)
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(DEADLINE)
        s.connect(self.sock)
        b = s.makefile("rwb")
        self.socks += [b, s]
        self.send(b, {"op": "hello", "protocol": w.PROTOCOL})
        hello = json.loads(b.readline())
        self.assertEqual((hello["queue"], hello["recording"]), (0, False))
        self.assertEqual(json.loads(b.readline())["op"], "recent")
        now = json.loads(b.readline())
        self.assertEqual((now["op"], now["id"], now["playing"]), ("playing", "long", True))
        self.assertGreaterEqual(now["piece"], 2)

    def test_recordings_only_while_the_switch_is_there_and_gone_at_stop(self):
        rec = os.path.join(self.tmp, "rec")
        switch = os.path.join(self.tmp, "test-mode.json")
        Path(switch).write_text('{"recorder": true}')
        os.makedirs(rec)
        Path(rec, "left-by-a-killed-worker.wav").write_bytes(b"x")
        p = self.start("--record", rec, "--record-switch", switch)
        _, f = self.client()
        self.assertEqual(os.listdir(rec) if os.path.isdir(rec) else [], [])  # cleared at start
        self.send(f, {"op": "say", **say("a", "One. Two.")})
        self.assertEqual(self.read_until(f, lambda m: m.get("op") == "done")["result"], "played")
        self.assertEqual(len(os.listdir(rec)), 2)
        os.unlink(switch)
        self.send(f, {"op": "say", **say("b", "Three. Four.")})
        self.assertEqual(self.read_until(f, lambda m: m.get("op") == "done")["result"], "played")
        self.assertEqual(len(os.listdir(rec)), 2)  # held silently, nothing more written
        self.send(f, {"op": "quit"})
        self.assertEqual(p.wait(DEADLINE), 0)
        self.assertFalse(os.path.exists(rec))

    def test_a_lone_surrogate_in_a_label_or_text_never_stops_the_queue(self):
        # An emoji cut in half by a UTF-16 slice on the host side arrives as a lone surrogate escape.
        self.start()
        _, f = self.client()
        f.write(b'{"op":"say","id":"a","kind":"reply","tabId":"t1","text":"Done \\ud83d.","lang":"en",'
                b'"voice":"af_heart","speed":1.0,"label":"Reply \\ud83d"}' + b"\n")
        f.flush()
        self.assertIn(self.read_until(f, lambda m: m.get("op") == "done" and m.get("id") == "a")["result"],
                      ("played", "failed"))
        self.send(f, {"op": "say", **say("b", "Still here.", tab="t2")})
        rows = []
        done = self.read_until(f, lambda m: (rows.append(m["list"]) if m.get("op") == "recent" else None) or
                               (m.get("op") == "done" and m.get("id") == "b"))
        self.assertEqual(done["result"], "played")
        a = next(r for r in rows[-1] if r["id"] == "a")
        self.assertEqual(a["label"], "Reply " + chr(0xFFFD))

    def test_a_streamed_reply_over_the_socket_takes_only_its_own_hosts_appends(self):
        self.start()
        _, a = self.client()
        _, b = self.client()

        def send(f, msg):
            f.write((json.dumps(msg) + "\n").encode())
            f.flush()

        send(a, {"op": "say", **say("s1", "One.", stream=True)})
        send(b, {"op": "append", "id": "s1", "text": "Not yours."})
        send(b, {"op": "end", "id": "s1"})
        send(a, {"op": "append", "id": "s1", "text": "Two."})
        send(a, {"op": "end", "id": "s1"})
        self.assertEqual(self.read_until(a, lambda m: m.get("op") == "done")["result"], "played")
        pieces = [json.loads(l)["piece"] for l in Path(self.log).read_text().splitlines()]
        self.assertEqual(pieces, ["One.", "Two."])
        send(a, {"op": "say", **say("s2", "Mail.", kind="inbox", tab=None, stream=True)})
        done = self.read_until(a, lambda m: m.get("op") == "done")
        self.assertEqual((done["id"], done["result"], done["reason"]), ("s2", "failed", "bad stream"))

    def test_the_socket_is_private(self):
        self.start()
        self.client()
        self.assertEqual(os.stat(self.sock).st_mode & 0o077, 0)


if __name__ == "__main__":
    unittest.main()
