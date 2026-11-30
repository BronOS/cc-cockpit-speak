"""QA (Verify, 005-speak): a stop must end the item it stops at once, even while the next piece is being made.

Found in the real app (Kokoro, load 6 to 9): `ccc speak stop` during a 5-piece reply answered `stopped` 7.3 s later, a
turn start in that tab 9.2 s later (the same tab's next reply waited all that time); during a 1-piece reply the same
stop took 86 ms and the turn start 225 ms. `_play_pieces` keeps going after the cancel: the loop waits for the piece
being made (`next_file.wait()`), starts the one after it (`_synth_async(parts[i + 1])`) before it checks `cancelled()`,
and waits for that one too after the loop. So the item's end, its answer, the panel's now-playing and the next item
wait for up to two syntheses (about 3.5 s each under that load).

Here the voice takes 1 s to make every piece after the first: a stop 0.2 s into the first piece must answer within
0.5 s, and the waiting reply of another tab must start within 0.5 s of the stop. Run: python3 -m unittest discover -s worker.
"""
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import speak_worker as w  # noqa: E402
from test_worker import Recorder, say, until  # noqa: E402

SLOW = 1.0  # seconds to make a later piece: the real Kokoro under load took about 3.5


class SlowLaterPieces(w.FakeVoice):
    """The fake voice, with every piece but the reply's first sentence taking SLOW seconds to make."""

    def __init__(self, first, *a, **kw):
        super().__init__(*a, **kw)
        self.first = first

    def synth(self, text, lang, voice, speed):
        if text not in (self.first, "Other tab.", "Newer."):  # the other items' own pieces are quick
            time.sleep(SLOW)
        return super().synth(text, lang, voice, speed)


class StopWhileTheNextPieceIsMade(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.rec = Recorder()
        # First piece: 60 words at 0.02 s a word, 1.2 s of audio. Then three more pieces (chunks of at most 320 chars).
        self.first = " ".join(["word"] * 59) + " end."
        self.text = self.first + " " + " ".join(f"Sentence number {i} goes on for a while here." for i in range(25))
        self.assertGreaterEqual(len(w.pieces(self.text)), 3)
        self.voice = SlowLaterPieces(self.first, 0.02, self.tmp.name)
        self.q = w.Queue(self.voice, w.Player([]), self.rec.send, self.rec.broadcast, max_age=60.0,
                         fake_log=self.rec.log)
        self.thread = threading.Thread(target=self.q.run, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.q.close()
        self.thread.join(5)
        self.tmp.cleanup()

    def _stop_during_the_first_piece(self, stop):
        self.q.say(say("a", self.text), None)
        self.q.say(say("b", "Other tab.", tab="t2"), None)
        until(lambda: self.rec.played, "the first piece")
        time.sleep(0.2)  # into the first piece (1.2 s long); the second is being made (1 s)
        t0 = time.monotonic()
        stop()
        self.assertEqual(self.rec.result("a"), "stopped")
        answered = time.monotonic() - t0
        until(lambda: any(p[0] == "b" for p in self.rec.played), "the other tab's reply")
        next_started = time.monotonic() - t0
        return answered, next_started

    def test_ccc_speak_stop_ends_the_item_at_once(self):
        answered, next_started = self._stop_during_the_first_piece(lambda: self.q.stop(tab="t1"))
        self.assertLess(answered, 0.5, f"stopped answered {answered:.2f} s after the stop")
        self.assertLess(next_started, 0.5, f"the next item started {next_started:.2f} s after the stop")

    def test_a_newer_reply_in_the_same_tab_starts_at_once(self):
        self.q.say(say("a", self.text), None)
        until(lambda: self.rec.played, "the first piece")
        time.sleep(0.2)
        t0 = time.monotonic()
        self.q.say(say("c", "Newer."), None)
        self.assertEqual(self.rec.result("a"), "replaced")
        until(lambda: any(p[0] == "c" for p in self.rec.played), "the newer reply")
        started = time.monotonic() - t0
        self.assertLess(started, 0.5, f"the newer reply started {started:.2f} s after it came")


if __name__ == "__main__":
    unittest.main()
