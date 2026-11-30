"""speak_worker: the one voice process of the Speak plugin, shared by every cockpit window.

Started by a plugin host through ctx.processes (lib/runtime.js) as
    python -I -B speak_worker.py --run <dir> --socket <path> --models <dir> --player <json argv> [--ru]
and reached over a local socket (a Unix socket on macOS and Linux, a named pipe on Windows) with one JSON object per line.

- One worker for the app: it holds an OS lock on <run>/worker.lock for its life. A second one started meanwhile (two
  windows at once) cannot take it and exits with EXIT_LOCKED at once; its host connects to the first one instead. The
  socket file left by a killed worker is removed only by the next lock holder, so a live worker's socket is never taken.
- It dies with the window whose host started it (ctx.processes kills the whole process group, the player included);
  the other hosts reconnect or start a new one. Nothing is kept across that: queued items are gone, and hosts re-send
  announcements (the key makes that safe) but never replies.
- The queue is the app's, so windows never talk over each other:
    a reply replaces that tab's playing or queued reply; a reply older (stamp) than the tab's newest is dropped;
    an announcement (inbox, calendar, autopilot) cuts in after the reply's current piece, then the reply goes on;
    an autopilot announcement carries the tab Autopilot opened, but a reply of that tab never replaces it, and a stop
    naming only the tab (its turn started) stops that tab's reply, not the announcement;
    a reply arriving during an announcement waits for it; an announcement queued over --max-age seconds is dropped;
    a key is said once for the worker's life; a sample (the Play button) replaces whatever plays, with no resume.
- Text arrives cleaned by the host; it is split here with chunks() (the first sentence alone, so speech starts within
  about a second). A piece the voice cannot say is skipped, never the rest.
- A reply may come as a stream (a say with stream: true, then append and end from the same connection), while its
  translation is being written: the item plays as its text grows. When it has said all it has, it waits for more (the
  lock released, so stop, replace, close and announcements go on as usual; its host hears {op: starved, starved: true},
  then false once text came), and ends once the host sends end, its connection goes, or its voice waited STREAM_IDLE
  seconds with nothing to say (a host that hung).
- Text is never written to stderr or a log: the host shows the last stderr line of an early death as the reason.

Only the standard library is imported until a voice is loaded, so the tests run on any Python 3.10+ with --fake-voice.
"""
import argparse
import array
import hashlib
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import traceback
import wave

# onnxruntime 1.32 carries Microsoft's OneDS telemetry: without this it writes a device id and an event store under
# ~/Library/Application Support/Microsoft/DeveloperTools (seen on macOS, 2026-11-29), outside the plugin's folder. Set
# before any voice is imported (the native library reads it at load), here at import so --check gets it too.
os.environ["ORT_DISABLE_TELEMETRY"] = "1"

PROTOCOL = 2  # 2: a reply may stream (say with stream, then append and end)
EXIT_LOCKED = 75  # another worker holds the lock: not a failure, the host connects to that one
MAX_LINE = 1024 * 1024  # bytes per message; the host sends at most 64 KiB of text
MAX_TEXT = 256 * 1024  # characters
KINDS = ("reply", "inbox", "calendar", "autopilot")
ANNOUNCEMENTS = ("inbox", "calendar", "autopilot")
TOO_LONG = object()  # a piece the voice did not make in time
CANCELLED = object()  # the item was stopped while its piece was being made
LOAD_TIMEOUT = 180  # seconds for a voice to load; past it the item fails and the queue goes on
SYNTH_TIMEOUT = 60  # seconds for one piece to be made
# Seconds an open (streamed) item, its voice starved, waits for its host's next text before it ends itself: a host
# that hung. Longer than the host's own stall (lib/pieces.js STARVED_MS, 60 s), which ends a slow translation first.
STREAM_IDLE = 90
ENDED = object()  # an open item has no more text: its host ended it, went, or went quiet
RECENT_MAX = 20  # the Recent panel's list: in this process's memory only, never on disk or in the log
RECENT_TEXT = 20000  # characters of each row's text sent to the hosts
OUT_MAX = 8 * 1024 * 1024  # bytes waiting for one connection: past it, that reader is too slow and is dropped
MAX_LABEL = 200
SAMPLE_TEXT = {
    "en": "Hello. This is how I sound when I read Claude's replies to you.",
    "ru": "Привет. Так звучит мой голос, когда я читаю ответы Клода.",
    "es": "Hola. Así sueno cuando te leo las respuestas de Claude.",
    "fr": "Bonjour. Voici ma voix quand je te lis les réponses de Claude.",
    "it": "Ciao. Ecco come suono quando ti leggo le risposte di Claude.",
    "pt-br": "Olá. É assim que eu soo quando leio para você as respostas do Claude.",
    "hi": "नमस्ते। क्लॉड के जवाब इसी आवाज़ में पढ़े जाएँगे।",
}
LANGS = tuple(SAMPLE_TEXT)  # the say's lang: the translation targets' codes (lib/pins.js LANGS, kept equal by a test)
# Kokoro voices name their language by the id's first letter; the espeak-ng language each is said with.
KOKORO_LANG = {"a": ("en", "en-us"), "b": ("en", "en-gb"), "e": ("es", "es"), "f": ("fr", "fr-fr"),
               "i": ("it", "it"), "p": ("pt-br", "pt-br"), "h": ("hi", "hi")}
# Silero's SSML takes a rate, but only in these steps ("80%" sounds like "slow", "120%" like "fast": measured on
# v5_ru), so the person's speed is mapped to the nearest one.
RU_RATES = ((0.85, "x-slow"), (0.95, "slow"), (1.1, "medium"), (1.3, "fast"))


# ---------- text into pieces (the prototype's rule; tests in test_worker.py) ----------

def chunks(paragraphs, size=320, first_alone=True):
    """Pieces for the voice: the first sentence alone so speech starts within about a second, then up to size chars.
    first_alone False: text a streamed item got later, while it was already speaking, is grouped from its start."""
    sentences = [b for p in paragraphs for x in re.split(r"(?<=[.!?।])\s+", p) if x.strip()  # ।: Hindi's full stop
                 for b in bounded(x, size)]
    if not sentences:
        return []
    out, cur = ([sentences[0]], "") if first_alone else ([], "")
    for s in sentences[1:] if first_alone else sentences:
        if cur and len(cur) + 1 + len(s) > size:
            out.append(cur)
            cur = s
        else:
            cur = f"{cur} {s}".strip()
    if cur:
        out.append(cur)
    return out


def drain(fd, size=65536):
    """Reads fd to its end, keeping nothing: stdin's end is the host gone. One read() of all of it once buffered
    whatever came, and a stdin that never ends (/dev/zero) took the whole machine's memory."""
    while os.read(fd, size):
        pass


def bounded(sentence, size):
    """A sentence longer than size cut into parts of at most size chars, at the last space where there is one: a
    text with no full stop is never handed to the voice whole (phonemes and audio grow with the piece)."""
    out = []
    while len(sentence) > size:
        cut_at = sentence.rfind(" ", 0, size + 1)
        if cut_at <= 0:
            cut_at = size
        out.append(sentence[:cut_at].strip())
        sentence = sentence[cut_at:].strip()
    if sentence:
        out.append(sentence)
    return [s for s in out if s]


def pieces(text, first_alone=True):
    return chunks([p.strip() for p in text.split("\n") if p.strip()], first_alone=first_alone)


def ru_rate(speed):
    for limit, name in RU_RATES:
        if speed < limit:
            return name
    return "x-fast"


def kokoro_lang(voice, lang):
    """The espeak-ng language for a Kokoro voice of lang, or None when the voice is not one of lang's (a Spanish voice
    reading English text, or a Japanese one, would mispronounce all of it)."""
    entry = KOKORO_LANG.get(voice[:1])
    if entry is None or voice[1:3] not in ("f_", "m_") or entry[0] != lang:
        return None
    return entry[1]


PEAK = 0.89  # about -1 dBFS: the loudest a piece is written


def fit_level(samples, limit=PEAK):
    """Samples scaled down when their peak passes limit, for both voices. Some Kokoro voices go past full scale
    (Italian if_sara and Hindi hf_alpha and hm_psi reached 1.17 on plain sentences) and the 16-bit file would clip them
    into a crackle; Silero pieces reached 0.99. A quieter piece is left as it is (never made louder)."""
    peak = float(abs(samples).max()) if len(samples) else 0.0
    return samples * (limit / peak) if peak > limit else samples


def engine(lang):
    """Which install says lang: Silero for Russian, Kokoro (the English install) for every other language."""
    return "ru" if lang == "ru" else "en"


# ---------- voices ----------

class Voices:
    """Kokoro for English, Silero for Russian; each loaded once, in the background, at start."""

    def __init__(self, models, ru, tmp):
        self.models, self.ru_on, self.tmp = models, ru, tmp
        self.kokoro = self.silero = None
        self.errors = {}
        self.loaded = {"en": threading.Event(), "ru": threading.Event()}
        self.load_timed_out = {}
        self.n = 0
        self.n_lock = threading.Lock()

    def available(self):
        return {"en": os.path.exists(os.path.join(self.models, "kokoro-v1.0.onnx")),
                "ru": self.ru_on and os.path.exists(os.path.join(self.models, "v5_ru.pt"))}

    def preload(self):
        def run():
            try:
                from kokoro_onnx import Kokoro
                self.kokoro = Kokoro(os.path.join(self.models, "kokoro-v1.0.onnx"),
                                     os.path.join(self.models, "voices-v1.0.bin"))
            except Exception as e:  # the reason, never a traceback with text in it
                self.errors["en"] = f"{type(e).__name__}: {e}"[:200]
            finally:
                self.loaded["en"].set()
            if not self.available()["ru"]:
                self.loaded["ru"].set()
                return
            try:
                import torch
                torch.set_num_threads(max(1, min(4, os.cpu_count() or 1)))
                model = torch.package.PackageImporter(os.path.join(self.models, "v5_ru.pt")).load_pickle(
                    "tts_models", "model")
                model.to("cpu")
                self.silero = model
            except Exception as e:
                self.errors["ru"] = f"{type(e).__name__}: {e}"[:200]
            finally:
                self.loaded["ru"].set()

        threading.Thread(target=run, daemon=True).start()

    def unavailable(self, lang):
        """Why lang cannot be said, or None."""
        lang = engine(lang)
        if not self.available()[lang]:
            return "the Russian voices are not installed" if lang == "ru" else "the English voice is not installed"
        if lang in self.load_timed_out and not self.loaded[lang].is_set():
            return self.load_timed_out[lang]  # once is enough: later items fail at once until it loads
        if not self.loaded[lang].wait(LOAD_TIMEOUT):
            self.load_timed_out[lang] = f"the {'Russian' if lang == 'ru' else 'English'} voice did not load in {LOAD_TIMEOUT} s"
            return self.load_timed_out[lang]
        return self.errors.get(lang)

    def synth(self, text, lang, voice, speed):
        """A wav file for text; raises when the voice cannot say it."""
        import soundfile
        if lang == "ru":
            from xml.sax.saxutils import escape
            ssml = f'<speak><prosody rate="{ru_rate(speed)}">{escape(text)}</prosody></speak>'
            audio = self.silero.apply_tts(ssml_text=ssml, speaker=voice, sample_rate=48000, put_accent=True,
                                          put_yo=True)
            samples, rate = fit_level(audio.numpy()), 48000
        else:
            kl = kokoro_lang(voice, lang)
            if kl is None:
                raise ValueError("this voice does not speak this language")
            samples, rate = self.kokoro.create(text, voice=voice, speed=speed, lang=kl)
            samples = fit_level(samples)
        # Two synths can run at once (a reply's next piece is made while an announcement cutting in is): the file's
        # number is taken in one step under a lock, so they never write the same file.
        with self.n_lock:
            self.n += 1
            n = self.n
        path = os.path.join(self.tmp, f"piece-{os.getpid()}-{n}.wav")
        soundfile.write(path, samples, rate)
        return path


class FakeVoice:
    """Tests: silence of seconds_per_word per word, written with the standard library; "UNSAYABLE" raises."""

    def __init__(self, seconds_per_word, tmp, log=None, ru=True):
        self.spw, self.tmp, self.log, self.ru_on, self.n = seconds_per_word, tmp, log, ru, 0
        self.lock = threading.Lock()

    def available(self):
        return {"en": True, "ru": self.ru_on}

    def preload(self):
        pass

    def unavailable(self, lang):
        return None if self.available()[engine(lang)] else "the Russian voices are not installed"

    def synth(self, text, lang, voice, speed):
        if "UNSAYABLE" in text:
            raise ValueError("the fake voice cannot say this")
        if "HANGS" in text:
            threading.Event().wait()  # a voice that never returns
        with self.lock:
            self.n += 1
            n = self.n
        path = os.path.join(self.tmp, f"piece-{os.getpid()}-{n}.wav")
        rate = 8000
        frames = int(rate * self.spw * max(1, len(text.split())))
        with wave.open(path, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(rate)
            w.writeframes(b"\0\0" * frames)
        return path


# ---------- playing one file ----------

def wav_seconds(path):
    """The length of a PCM wav (what soundfile and the fake voice write) from its header alone; 0 when unreadable."""
    try:
        with wave.open(path, "rb") as w:
            return w.getnframes() / float(w.getframerate())
    except (OSError, EOFError, wave.Error, ZeroDivisionError):
        return 0.0


def wav_facts(path):
    """(seconds, peak 0..1) of a 16-bit PCM wav, for the recorder's log only (it reads every sample)."""
    try:
        with wave.open(path, "rb") as w:
            seconds = w.getnframes() / float(w.getframerate())
            if w.getsampwidth() != 2:
                return seconds, 0.0
            samples = array.array("h", w.readframes(w.getnframes()))
        peak = max((abs(s) for s in samples), default=0) / 32768.0
        return seconds, round(peak, 4)
    except (OSError, EOFError, wave.Error, ZeroDivisionError):
        return 0.0, 0.0


class Player:
    """The system player (argv from lib/player.js, "{file}" replaced); stop() kills it.

    record: checks against the real app (test-mode.json): each piece is copied there as a wav (its length and peak
    logged) and held for its length instead of played, so the order and the timing stay real and nothing is heard.
    switch: that file; a piece is written only while it is there (else held silently, nothing written)."""

    def __init__(self, argv, record=None, log=None, switch=None, grace=5.0):
        self.argv, self.record, self.log, self.switch, self.n = argv, record, log, switch, 0
        self.grace = grace  # a player still running this long after its file's length has hung: it is killed

    def play(self, path, cancelled, item=None):
        """Plays path until it ends or cancelled() is true. Returns None, or why it failed."""
        if self.record:
            return self._record(path, cancelled, item)
        if not self.argv:
            return self._fake(path, cancelled)
        argv = [path if a == "{file}" else a for a in self.argv]
        try:
            proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL)
        except OSError as e:
            return f"cannot start {os.path.basename(argv[0])}: {e.strerror or e}"
        # A hung player (an audio device gone, a stuck daemon) would hold the app-wide queue for good.
        deadline = time.monotonic() + wav_seconds(path) + self.grace
        while proc.poll() is None:
            if cancelled():
                proc.kill()
                proc.wait()
                return None
            if time.monotonic() > deadline:
                proc.kill()
                proc.wait()
                return f"{os.path.basename(argv[0])} did not finish: stopped"
            time.sleep(0.02)
        return None if proc.returncode == 0 else f"{os.path.basename(argv[0])} exited with {proc.returncode}"

    def _record(self, path, cancelled, item):
        import shutil
        if self.switch and not os.path.isfile(self.switch):
            return self._fake(path, cancelled)  # the switch went: no more audio on disk; the next worker plays again
        self.n += 1
        safe = re.sub(r"[^A-Za-z0-9_.-]", "_", item.id if item else "piece")[:60]
        dest = os.path.join(self.record, f"{int(time.time() * 1000)}-{self.n:04d}-{safe}.wav")
        try:
            # The text as audio: a folder and files only this user can read, made new (never through a link).
            os.makedirs(self.record, mode=0o700, exist_ok=True)
            os.chmod(self.record, 0o700)
            fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
            with os.fdopen(fd, "wb") as out, open(path, "rb") as src:
                shutil.copyfileobj(src, out)
        except OSError as e:
            return f"cannot record the piece ({e.strerror or e})"
        seconds, peak = wav_facts(dest)
        if self.log:
            self.log("recorded", item, seconds=round(seconds, 3), peak=peak, file=os.path.basename(dest))
        return self._fake(path, cancelled)

    def _fake(self, path, cancelled):
        end = time.monotonic() + wav_seconds(path)
        while time.monotonic() < end:
            if cancelled():
                return None
            time.sleep(0.005)
        return None


# ---------- the queue ----------

class Item:
    def __init__(self, msg, conn, now):
        self.id = msg["id"]
        self.rid = msg.get("rid") or msg["id"]  # who gets the answer: a repeat plays under its row's id
        self.repeat = bool(msg.get("repeat"))
        self.label = msg.get("label")
        self.key = msg.get("key")
        self.kind = msg["kind"]
        self.tab = msg.get("tabId")
        self.stamp = msg.get("stamp")
        self.text = msg["text"]
        self.lang = msg["lang"]
        self.voice = msg["voice"]
        self.speed = msg["speed"]
        self.conn = conn
        self.queued_at = now
        self.cancel = None  # the result once something ended it: 'replaced' or 'stopped'
        self.reason = None
        # A streamed reply: open while its host may still append text (only from conn, the one that said it). A
        # repeat plays a row's whole text and is never open.
        self.open = bool(msg.get("stream")) and self.kind == "reply" and not self.repeat
        self.appends = 0
        # Since when the voice has played all of this open item's text and waits for more (None while it has some):
        # the host hears it ("starved", then "fed"), which is what its own stall counts, and the idle bound counts
        # from it, so a host slow to send while the voice is still busy is never taken for a dead one.
        self.starved_at = None


class Feed:
    """The pieces of the item playing: those cut so far, and how much of its text they cover (a streamed item's text
    grows while it plays). Under the queue's lock."""

    def __init__(self, parts, used):
        self.parts, self.used = parts, used


class Queue:
    """Every rule of the order lives here, under one lock; play() runs on its own thread."""

    def __init__(self, voice, player, send, broadcast, max_age=60.0, clock=time.monotonic, fake_log=None, log=None,
                 wall=time.time, synth_timeout=SYNTH_TIMEOUT, stream_idle=STREAM_IDLE):
        self.synth_timeout, self.stream_idle = synth_timeout, stream_idle
        self.voice, self.player, self.send, self.broadcast = voice, player, send, broadcast
        self.max_age, self.clock, self.fake_log, self.wall = max_age, clock, fake_log, wall
        self.log = log or (lambda *a, **k: None)
        self.seeded = False  # a host's rows were taken (Queue.seed)
        self.recent = []  # newest first, at most RECENT_MAX: {id, kind, tabId, label, text, lang, voice, speed, at, result}
        self.queue_len = 0
        self.now_playing = None  # the last progress message of the item playing
        self.cv = threading.Condition()
        self.waiting = []  # FIFO
        self.current = []  # the items being played: [reply] or [reply, announcement cutting in] or [announcement]
        self.seen = set()  # keys said or queued in this worker's life
        self.newest = {}  # tab -> newest reply stamp
        self.closed = False

    # --- intake (reader threads) ---

    def say(self, msg, conn):
        with self.cv:
            item = Item(msg, conn, self.clock())
            self.log("say", item, stream=True if item.open else None)
            if item.key is not None:
                if item.key in self.seen:
                    self.log("dropped", item, reason="duplicate")
                    return self._answer(item, "duplicate")
                self.seen.add(item.key)
            if item.repeat or item.kind == "sample":
                # A click (Play, Repeat): replaces whatever plays, no resume, and goes first.
                for other in self.current:
                    self._end(other, "replaced")
                self.waiting.insert(0, item)
                self.log("queued", item)
                self._queue_changed()
                return self.cv.notify_all()
            if item.kind == "reply":
                if item.stamp is not None and item.tab is not None:
                    if item.stamp < self.newest.get(item.tab, float("-inf")):
                        self.log("dropped", item, reason="older than the tab's newest reply")
                        return self._answer(item, "dropped", "an older reply than the tab's newest")
                    self.newest[item.tab] = item.stamp
                for other in self._replies(item.tab):
                    self._end(other, "replaced")
            self.waiting.append(item)
            self.log("queued", item)
            self._queue_changed()
            self.cv.notify_all()

    def seed(self, rows):
        """A host's rows from the worker before this one (Recent outlives a restart; memory only, never on disk). Only
        into an empty list never seeded: the first seed wins, and a worker that has said anything keeps its own."""
        with self.cv:
            if self.recent or self.seeded or not rows:
                return False
            self.seeded = True
            self.recent = rows[:RECENT_MAX]
            self._recent_changed()
            return True

    def append(self, id, text, conn):
        """More text for an open item: played after what it has, in order. Only from the connection that said it."""
        with self.cv:
            item = self._open_item(id, conn)
            if item is None:
                return
            if len(item.text) + 1 + len(text) > MAX_TEXT:
                return self._close_stream(item, "too long")
            item.text = f"{item.text} {text}"
            item.appends += 1
            self._fed(item)
            self._recent_text(item, broadcast=False)  # the panel gets the whole text at the end
            self.cv.notify_all()

    def end(self, id, conn):
        """The host's last word on an open item: it plays what it has, then ends."""
        with self.cv:
            item = self._open_item(id, conn)
            if item is not None:
                self._close_stream(item, "end")

    def conn_gone(self, conn):
        """A host went: nothing more can come for its open items, which play what they have and end."""
        with self.cv:
            for item in self.current + self.waiting:
                if item.open and item.conn is conn:
                    self._close_stream(item, "the host went")

    def repeat(self, rid, of, conn):
        """Plays a recent row again: its exact text, voice, lang and speed, never deduped, under the row's id."""
        with self.cv:
            row = next((r for r in self.recent if r["id"] == of), None)
            if row is None:
                return self.send(conn, {"op": "done", "id": rid, "result": "failed", "reason": "not in the recent list"})
            msg = {"id": row["id"], "rid": rid, "repeat": True, "kind": row["kind"], "tabId": row["tabId"],
                   "label": row["label"], "text": row["text"], "lang": row["lang"], "voice": row["voice"],
                   "speed": row["speed"]}
        self.say(msg, conn)

    def stop(self, tab=None, kind=None, id=None):
        with self.cv:
            for item in list(self.current) + list(self.waiting):
                # A stop by tab alone is the tab's own reading (its turn started, it closed): its reply. An autopilot
                # announcement carries the tab it opened, which starts a turn at once; it must not cut that off.
                kind_ok = item.kind == kind if kind is not None else (tab is None or item.kind == "reply")
                if (tab is None or item.tab == tab) and kind_ok and (id is None or item.id == id):
                    self._end(item, "stopped")
            self._queue_changed()
            self.cv.notify_all()

    def close(self):
        with self.cv:
            self.closed = True
            for item in list(self.current) + list(self.waiting):
                self._end(item, "stopped", "the voice process is stopping")
            self.cv.notify_all()

    # --- helpers, under the lock ---

    def _replies(self, tab):
        return [i for i in self.current + self.waiting if i.kind == "reply" and i.tab == tab]

    def _open_item(self, id, conn):
        """The open item id said by conn, or None (another window's, a repeat of it, or already ended)."""
        for item in self.current + self.waiting:
            if item.id == id and item.open and item.conn is conn:
                return item
        return None

    def _starve(self, item, starving):
        """The voice played all an open item has and waits for more: its host hears it once, until fed. starving() is
        read here, under the lock: the play thread saw the next piece wait for text without it, and an append may have
        come since (a report then would count a stall on the host while the voice is about to have text)."""
        with self.cv:
            if item.open and item.starved_at is None and item.cancel is None and starving():
                item.starved_at = self.clock()
                self.send(item.conn, {"op": "starved", "id": item.id, "starved": True})

    def _fed(self, item):
        """Text came (or the wait ended): the host's starved report is taken back. Under the lock. A report sent just
        before an append reached the worker reaches the host after it handed that text over; this one, sent after
        the append, then stops the host's stall again (one connection keeps the order)."""
        if item.starved_at is not None:
            item.starved_at = None
            self.send(item.conn, {"op": "starved", "id": item.id, "starved": False})

    def _close_stream(self, item, reason):
        item.open = False
        self.log("stream-end", item, reason=reason, appends=item.appends)
        self._recent_text(item, broadcast=True)
        self.cv.notify_all()

    def _recent_text(self, item, broadcast):
        """A streamed item's row (listed at its play start) gets the text it has now: Repeat says it all."""
        for r in self.recent:
            if r["id"] == item.id:
                r["text"] = item.text
                if broadcast:
                    self._recent_changed()
                return

    def _end(self, item, result, reason=None):
        """Ends a playing item (its piece stops at once) or takes a waiting one out."""
        item.open = False  # a stopped or replaced stream takes no more text
        if item in self.waiting:
            self.waiting.remove(item)
            self.log(result if result == "stopped" else "dropped", item, reason=reason or result)
            self._answer(item, result, reason)
        elif item.cancel is None:
            item.cancel, item.reason = result, reason

    def _answer(self, item, result, reason=None):
        msg = {"op": "done", "id": item.rid, "result": result}
        if reason:
            msg["reason"] = reason
        self.send(item.conn, msg)

    def _expire(self):
        now = self.clock()
        for item in [i for i in self.waiting if i.kind in ANNOUNCEMENTS]:
            if now - item.queued_at > self.max_age:
                self.waiting.remove(item)
                self.log("dropped", item, reason="waited too long")
                self._answer(item, "dropped", f"waited over {int(self.max_age)} s")
                self._queue_changed()

    def _take(self, announcements_only=False):
        """The next item to play, or None: a sample first, then the oldest announcement, then the oldest reply."""
        self._expire()
        for i in self.waiting:
            if (i.kind == "sample" or i.repeat) and not announcements_only:
                self.waiting.remove(i)
                self._queue_changed()
                return i
        for i in self.waiting:
            if i.kind in ANNOUNCEMENTS and not i.repeat:
                self.waiting.remove(i)
                self._queue_changed()
                return i
        if announcements_only:
            return None
        if self.waiting:
            item = self.waiting.pop(0)
            self._queue_changed()
            return item
        return None

    def _queue_changed(self):
        """Tells every host how many items wait (the status's queue length), when it changed. Under the lock."""
        n = len(self.waiting)
        if n != self.queue_len:
            self.queue_len = n
            self.broadcast({"op": "queue", "length": n})

    # --- the recent list (under the lock) ---

    def _remember(self, item):
        if item.kind == "sample":
            return
        self.recent = [r for r in self.recent if r["id"] != item.id]
        self.recent.insert(0, {"id": item.id, "kind": item.kind, "tabId": item.tab, "label": item.label,
                               "text": item.text, "lang": item.lang, "voice": item.voice, "speed": item.speed,
                               "at": int(self.wall() * 1000), "result": None})
        del self.recent[RECENT_MAX:]
        self._recent_changed()

    def _settle(self, item, result):
        for r in self.recent:
            if r["id"] == item.id:
                r["result"] = result
                self._recent_changed()
                return

    def recent_message(self):
        # The list goes to every host on each change: each row's text is cut for it (a reply is at most 6,000
        # characters by the host's cap; the worker takes up to MAX_TEXT). Repeat plays this worker's whole copy.
        # voice and speed too: a host keeps the rows through a worker restart and seeds the next worker with them, and
        # Repeat plays a row with its own voice and speed.
        keep = ("id", "kind", "tabId", "label", "text", "lang", "voice", "speed", "at", "result")
        rows = []
        for r in self.recent:
            row = {k: r[k] for k in keep if r[k] is not None}
            row["text"] = row["text"][:RECENT_TEXT]
            rows.append(row)
        return {"op": "recent", "list": rows}

    def _recent_changed(self):
        self.broadcast(self.recent_message())

    # --- the playing thread ---

    def run(self):
        while True:
            with self.cv:
                item = None
                while item is None and not self.closed:
                    item = self._take()
                    if item is None:
                        self.cv.wait(0.25)
                if self.closed:
                    return
                # Into current in the same locked step as the take: in between, a stop or a newer reply would find it
                # in neither list and it would play in full.
                self.current.append(item)
            try:
                self._play(item)
            except Exception:  # never the play thread: this item ends failed, the queue goes on
                log_error("play: " + traceback.format_exc(limit=3))
                with self.cv:
                    if item in self.current:
                        self.current.remove(item)
                    self._answer(item, "failed", "the voice process failed on this item")

    def _play(self, item):
        """Plays an item already in current (put there under the lock by whoever took it)."""
        with self.cv:
            self._remember(item)
        self.log("play-start", item)
        self.broadcast({"op": "playing", "id": item.id, "tabId": item.tab, "kind": item.kind, "playing": True})
        result, reason = "played", None
        try:
            result, reason = self._play_pieces(item)
        except Exception as e:  # never the thread: one item fails, the queue goes on
            result, reason = "failed", f"{type(e).__name__}"
            log_error("play: " + traceback.format_exc(limit=3))
        with self.cv:
            self.current.remove(item)
            if item.open:
                # Over by a player failure or an exception with its stream still open: nothing more of it will play,
                # and the next piece's thread, waiting for text in _next_text, must end (the host's end no longer
                # finds the item once it is out of current).
                self._close_stream(item, "the item " + result)
            if item.cancel:
                result, reason = item.cancel, item.reason
            self._settle(item, result)
            self._answer(item, result, reason)
            if self.now_playing and self.now_playing["id"] == item.id:
                self.now_playing = None
        self.log("stopped" if result == "stopped" else "play-end", item, result=result, reason=reason)
        self.broadcast({"op": "playing", "id": item.id, "tabId": item.tab, "kind": item.kind, "playing": False})

    def _play_pieces(self, item):
        lang = item.lang
        why = self.voice.unavailable(lang)
        if why:
            return "failed", why
        with self.cv:  # a streamed item's text grows under the lock
            text = SAMPLE_TEXT[lang] if item.kind == "sample" and not item.text else item.text
            feed = Feed(pieces(text), len(item.text))
            if not feed.parts and not item.open:
                return "played", None
        said, failed, player_error = 0, 0, None
        cancelled = lambda: item.cancel is not None or self.closed
        heard_s, heard_chars = 0.0, 0  # for the estimate of the time left: seconds per character so far
        # While an open item waits for its next text an announcement waiting cuts in (as it does between pieces), and
        # then the voice is starved (its host hears it): only while the piece waited on still waits for text and none
        # came that it has not taken, both read under the lock. Between two pieces, with text queued, it is not.
        def starving():
            return next_file.starving() and not item.text[feed.used:].strip()

        def waiting():
            self._cut_in(item)
            self._starve(item, starving)

        cut_in = (lambda: self._cut_in(item)) if item.kind == "reply" else None
        on_wait = waiting if item.kind == "reply" else None
        next_file = self._synth_async(item, feed, 0)
        i = 0
        while True:
            path = next_file.wait(cancelled, on_wait)
            with self.cv:
                self._fed(item)
            if path is ENDED:
                next_file = None  # no more text: the item is done
                break
            if path is CANCELLED:
                break  # next_file is still this piece: discarded below, whenever it comes
            if path is TOO_LONG:
                # A hung voice: this item fails and the queue goes on (the stuck thread is a daemon; its file, if it
                # ever comes, lands in run/tmp, swept at the next start).
                return "failed", "the voice took too long"
            if cancelled():
                # Before the next piece is started: a stopped item makes nothing more (the voice's time goes to the
                # next item's first sentence).
                remove(path)
                next_file = None
                break
            piece = next_file.text()
            # The next piece is made while this one plays; for an open item, as soon as its text comes.
            next_file = self._synth_async(item, feed, i + 1)
            if path is None:
                failed += 1
            else:
                if self.fake_log:
                    self.fake_log({"id": item.id, "kind": item.kind, "tabId": item.tab, "piece": piece,
                                   "lang": lang, "voice": item.voice, "speed": item.speed})
                seconds = wav_seconds(path)
                heard_s, heard_chars = heard_s + seconds, heard_chars + len(piece)
                with self.cv:
                    known = list(feed.parts)  # an open item's count grows: "piece 3 of 5" so far
                after = sum(len(p) for p in known[i + 1:])
                left = seconds + (after * heard_s / heard_chars if heard_chars else 0)
                now = {"op": "playing", "id": item.id, "tabId": item.tab, "kind": item.kind, "playing": True,
                       "piece": i + 1, "pieces": max(len(known), i + 1), "leftMs": int(left * 1000)}
                with self.cv:
                    self.now_playing = now  # for a host that connects mid-item
                self.broadcast(now)
                err = self.player.play(path, cancelled, item)
                remove(path)
                if err:
                    player_error = err
                    break
                said += 1
            if cut_in and not cancelled():
                cut_in()  # an announcement waiting cuts in here, after the piece just said, and the reply goes on
            i += 1
        if next_file is not None:
            next_file.discard()
        if player_error:
            return "failed", player_error
        if said == 0 and failed and not cancelled():
            return "failed", "the voice could not say it"
        return "played", None

    def _cut_in(self, item):
        """Plays every announcement waiting, in the middle of item (a reply): between two pieces, or while it waits
        for its next text."""
        while True:
            with self.cv:
                if item.cancel is not None or self.closed:
                    return
                ann = self._take(announcements_only=True)
                if ann is not None:
                    self.current.append(ann)
                    # The voice is busy with the announcement: a starved reply is not starved meanwhile, so the
                    # host's stall and the idle bound do not count it (reported again once it is over, if still so).
                    self._fed(item)
            if ann is None:
                return
            self._play(ann)

    def _next_text(self, item, feed, n, box):
        """Piece n's text, or None when there is none and will be none (the item ended, was stopped, or the queue
        closed). An open item's new text is cut into pieces as it comes; with none yet, this waits on the queue's
        condition, which releases the lock: stop, replace, close and new says go on meanwhile."""
        with self.cv:
            while True:
                if n < len(feed.parts):
                    return feed.parts[n]
                if item.cancel is not None or self.closed:
                    return None
                new = item.text[feed.used:]
                feed.used = len(item.text)
                if new.strip():
                    feed.parts.extend(pieces(new, first_alone=False))
                    continue
                if not item.open:
                    return None
                if item.starved_at is not None and self.clock() - item.starved_at > self.stream_idle:
                    # Its host went quiet (hung, or died with its connection still open): what was said stays said.
                    self._close_stream(item, f"no text from the host for {self.stream_idle:g} s")
                    continue
                box["waiting"] = True
                try:
                    self.cv.wait(0.1)
                finally:
                    box["waiting"] = False

    def _synth_async(self, item, feed, n):
        """Piece n is made while the one before it plays: a one-slot future on its own thread, which first waits for
        the piece's text when an open item has not got it yet."""
        box = {"done": threading.Event(), "path": None, "text": None, "ended": False, "waiting": False,
               "synth_at": None}

        def make():
            try:
                text = self._next_text(item, feed, n, box)
                if text is None:
                    box["ended"] = True
                    return
                box["text"] = text
                box["synth_at"] = time.monotonic()
                box["path"] = self.voice.synth(text, item.lang, item.voice, item.speed)
            except Exception as e:  # a piece the voice cannot say is skipped, never the rest
                log_error(f"voice: a piece skipped ({type(e).__name__})")
            finally:
                box["done"].set()

        threading.Thread(target=make, daemon=True).start()

        timeout = self.synth_timeout

        class Pending:
            @staticmethod
            def wait(cancelled=lambda: False, waiting=None):
                """The piece's file, None when the voice could not say it, ENDED when there is no more text, TOO_LONG
                past the deadline (counted from the synth's start, never from a wait for text), or CANCELLED as soon
                as the item is stopped (a stop never waits on a slow or hung voice). waiting() runs while the piece's
                text has not come."""
                while not box["done"].wait(0.05):
                    if cancelled():
                        return CANCELLED
                    at = box["synth_at"]
                    if at is not None and time.monotonic() > at + timeout:
                        return TOO_LONG
                    if waiting is not None and box["waiting"]:
                        waiting()
                return ENDED if box["ended"] else box["path"]

            @staticmethod
            def text():
                return box["text"]

            @staticmethod
            def starving():
                """Whether the piece's thread waits for text now: set and cleared only under the queue's lock, read
                under it too."""
                return box["waiting"]

            @staticmethod
            def discard():
                """Removes the piece's file whenever it comes, without waiting here (a hung voice never blocks)."""
                if box["done"].is_set():
                    return remove(box["path"])
                threading.Thread(target=lambda: (box["done"].wait(), remove(box["path"])), daemon=True).start()

        return Pending


def remove(path):
    if isinstance(path, str) and path:
        try:
            os.unlink(path)
        except OSError:
            pass


# ---------- logging: reasons only, never text ----------

LOG = {"path": None}


def log_error(line):
    path = LOG["path"]
    if not path:
        return
    try:
        if os.path.exists(path) and os.path.getsize(path) > 256 * 1024:
            os.truncate(path, 0)
        with open(path, "a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {line.rstrip()}\n")
    except OSError:
        pass


class EventLog:
    """speak.log: what happened to each item, for checks against the real app. JSON lines, capped at 1 MB with one
    old file kept. An item is named by id, kind, tab, a hash of its key and its length: never its text or label."""

    CAP = 1024 * 1024

    def __init__(self, path):
        self.path, self.lock = path, threading.Lock()

    def __call__(self, ev, item=None, **extra):
        if not self.path:
            return
        entry = {"t": int(time.time() * 1000), "ev": ev}
        if item is not None:
            entry.update({"id": item.id, "kind": item.kind})
            if item.rid != item.id:
                entry["rid"] = item.rid
            if item.tab is not None:
                entry["tabId"] = item.tab
            if item.key is not None:
                # A key names its source (a mail's id, a meeting): only a hash of it, enough to tell two items apart.
                entry["keyHash"] = hashlib.sha256(item.key.encode("utf-8", "replace")).hexdigest()[:16]
            if item.repeat:
                entry["repeat"] = True
            entry["len"] = len(item.text)  # the length only: no hash of the text, which could confirm a guess
        entry.update({k: v for k, v in extra.items() if v is not None})
        line = json.dumps(entry, ensure_ascii=False) + "\n"
        with self.lock:
            try:
                if os.path.exists(self.path) and os.path.getsize(self.path) + len(line) > self.CAP:
                    os.replace(self.path, self.path + ".1")
                fd = os.open(self.path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
                try:
                    os.write(fd, line.encode("utf-8"))
                finally:
                    os.close(fd)
            except OSError:
                pass


# A lone UTF-16 surrogate (an emoji cut in half by a host's slice) decodes from JSON into a str that cannot be
# encoded as UTF-8: one in a label once made every later broadcast raise. Each one becomes U+FFFD on the way in.
LONE_SURROGATE = re.compile("[" + chr(0xD800) + "-" + chr(0xDFFF) + "]")


def repair(value):
    return LONE_SURROGATE.sub(chr(0xFFFD), value) if isinstance(value, str) else value


# ---------- checking a message ----------

def valid_say(msg):
    """None when msg is a say or sample this worker will take, else why not."""
    if not isinstance(msg.get("id"), str) or not 0 < len(msg["id"]) <= 100:
        return "bad id"
    kind = msg.get("kind")
    if kind not in KINDS + ("sample",):
        return "bad kind"
    if msg.get("lang") not in LANGS:
        return "bad lang"
    if not isinstance(msg.get("voice"), str) or not re.fullmatch(r"[a-z][a-z_]{1,31}", msg["voice"]):
        return "bad voice"
    if msg["lang"] != "ru" and kokoro_lang(msg["voice"], msg["lang"]) is None:
        return "bad voice"  # a voice of another language
    speed = msg.get("speed")
    if not isinstance(speed, (int, float)) or isinstance(speed, bool) or not 0.5 <= speed <= 2.0:
        return "bad speed"
    text = msg.get("text", "")
    if not isinstance(text, str) or len(text) > MAX_TEXT or (kind != "sample" and not text.strip()):
        return "bad text"
    for name in ("key", "tabId"):
        v = msg.get(name)
        if v is not None and (not isinstance(v, str) or not 0 < len(v) <= 300):
            return f"bad {name}"
    stamp = msg.get("stamp")
    if stamp is not None and (not isinstance(stamp, (int, float)) or isinstance(stamp, bool)):
        return "bad stamp"
    label = msg.get("label")
    if label is not None and (not isinstance(label, str) or len(label) > MAX_LABEL):
        return "bad label"
    stream = msg.get("stream")
    if stream is not None and (not isinstance(stream, bool) or (stream and kind != "reply")):
        return "bad stream"  # only a reply streams (its translation); an announcement is one sentence
    return None


def seed_row(r):
    """A recent row a host sends back (see Queue.seed), checked like a say, or None."""
    if not isinstance(r, dict):
        return None
    r = {k: repair(v) for k, v in r.items()}
    msg = {"id": r.get("id"), "kind": r.get("kind"), "text": r.get("text"), "lang": r.get("lang"),
           "voice": r.get("voice"), "speed": r.get("speed"), "label": r.get("label")}
    if r.get("tabId") is not None:
        msg["tabId"] = r["tabId"]
    if msg["kind"] not in KINDS or valid_say(msg) or len(msg["text"]) > RECENT_TEXT:
        return None
    at = r.get("at")
    if not isinstance(at, (int, float)) or isinstance(at, bool):
        return None
    result = r.get("result")
    if result is not None and not (isinstance(result, str) and re.fullmatch(r"[a-z]{1,20}", result)):
        result = None  # a word like "played" or "stopped", nothing else
    return {"id": msg["id"], "kind": msg["kind"], "tabId": msg.get("tabId"), "label": msg["label"],
            "text": msg["text"], "lang": msg["lang"], "voice": msg["voice"], "speed": float(msg["speed"]),
            "at": int(at), "result": result}


# ---------- the socket ----------

class Server:
    def __init__(self, args, queue_factory):
        self.args = args
        self.conns = set()
        self.lock = threading.Lock()
        self.queue = queue_factory(self.send, self.broadcast)
        self.stopping = threading.Event()

    def send(self, conn, msg):
        """Queues msg for conn's own writer thread: never blocks (it is called under the queue's lock, and a host
        that stops reading must not stall play and Stop for every window). Past OUT_MAX waiting, conn is dropped."""
        if conn is None:
            return
        # "replace": a last guard, since repair() runs on everything a host sends; a send must never raise (it runs in
        # the play thread and under the queue's lock).
        data = (json.dumps(msg, ensure_ascii=False) + "\n").encode("utf-8", "replace")
        with conn.wlock:
            if conn.dead:
                return
            if conn.out_bytes + len(data) > OUT_MAX:
                conn.dead = True
                conn.out.clear()
                conn.wcv.notify_all()
                threading.Thread(target=conn.close, daemon=True).start()
                return
            conn.out.append(data)
            conn.out_bytes += len(data)
            conn.wcv.notify_all()

    def writer(self, conn):
        while True:
            with conn.wlock:
                while not conn.out and not conn.dead:
                    conn.wcv.wait()
                if conn.dead:
                    return
                data = conn.out.popleft()
                conn.out_bytes -= len(data)
            try:
                conn.write(data)
            except OSError:
                with conn.wlock:
                    conn.dead = True
                conn.close()
                return

    def broadcast(self, msg):
        with self.lock:
            conns = [c for c in self.conns if c.hello]
        for c in conns:
            self.send(c, msg)

    def handle(self, conn, msg):
        msg = {k: repair(v) for k, v in msg.items()}
        op = msg.get("op")
        if op == "hello":
            conn.hello = True
            self.send(conn, {"op": "hello", "protocol": PROTOCOL, "pid": os.getpid(),
                             "voices": self.queue.voice.available(), "queue": self.queue.queue_len,
                             "recording": bool(self.args.record)})
            with self.queue.cv:
                self.send(conn, self.queue.recent_message())
                if self.queue.now_playing:
                    self.send(conn, self.queue.now_playing)
            return
        if not conn.hello:
            return
        if op in ("say", "sample"):
            # A repeat comes only through its own op, which reads the text from this worker's memory.
            msg = {k: v for k, v in msg.items() if k not in ("rid", "repeat")}
            if op == "sample":
                msg = {**msg, "kind": "sample", "text": msg.get("text") or ""}
            why = valid_say(msg)
            if why:
                if isinstance(msg.get("id"), str):
                    self.send(conn, {"op": "done", "id": msg["id"][:100], "result": "failed", "reason": why})
                return
            self.queue.say(msg, conn)
        elif op in ("append", "end"):
            sid, text = msg.get("id"), msg.get("text")
            if not isinstance(sid, str) or not 0 < len(sid) <= 100:
                return
            if op == "end":
                return self.queue.end(sid, conn)
            if not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT:
                return
            self.queue.append(sid, text, conn)
        elif op == "repeat":
            rid, of = msg.get("id"), msg.get("of")
            if not isinstance(rid, str) or not 0 < len(rid) <= 100 or not isinstance(of, str) or len(of) > 100:
                return
            self.queue.repeat(rid, of, conn)
        elif op == "stop":
            tab, kind, sid = msg.get("tabId"), msg.get("kind"), msg.get("id")
            if tab is not None and not isinstance(tab, str):
                return
            if kind is not None and kind not in KINDS + ("sample",):
                return
            if sid is not None and not isinstance(sid, str):
                return
            self.queue.stop(tab, kind, sid)
        elif op == "seed":
            rows = msg.get("list")
            if isinstance(rows, list):
                self.queue.seed([r for r in (seed_row(x) for x in rows[:RECENT_MAX]) if r])
        elif op == "quit":
            self.stopping.set()

    def serve_conn(self, conn):
        with self.lock:
            self.conns.add(conn)
        threading.Thread(target=self.writer, args=(conn,), daemon=True).start()
        buf = b""
        try:
            while not self.stopping.is_set():
                data = conn.read()
                if not data:
                    break
                buf += data
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    if not line.strip():
                        continue
                    try:
                        msg = json.loads(line.decode("utf-8"))
                    except (ValueError, UnicodeDecodeError):
                        continue
                    if isinstance(msg, dict):
                        self.handle(conn, msg)
                if len(buf) > MAX_LINE:
                    break  # a line this long is not ours: the connection goes
        except OSError:
            pass
        finally:
            with self.lock:
                self.conns.discard(conn)
            self.queue.conn_gone(conn)
            with conn.wlock:
                conn.dead = True
                conn.wcv.notify_all()
            conn.close()


class Outbox:
    """What a connection's writer thread sends, in order."""

    def __init__(self):
        import collections
        self.hello, self.wlock, self.dead = False, threading.Lock(), False
        self.wcv = threading.Condition(self.wlock)
        self.out, self.out_bytes = collections.deque(), 0


class SocketConn(Outbox):
    def __init__(self, sock):
        super().__init__()
        self.sock = sock

    def read(self):
        return self.sock.recv(65536)

    def write(self, data):
        self.sock.sendall(data)

    def close(self):
        # shutdown first: on Linux close() alone does not wake a thread blocked in recv or sendall on this socket,
        # so a dropped reader would live on (its says played, their answers discarded).
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass


class PipeConn(Outbox):
    """Windows: a multiprocessing named-pipe connection (message mode); lines are split the same way. Untested."""

    def __init__(self, conn):
        super().__init__()
        self.conn = conn

    def read(self):
        try:
            return self.conn.recv_bytes()
        except EOFError:
            return b""

    def write(self, data):
        self.conn.send_bytes(data)

    def close(self):
        try:
            self.conn.close()
        except OSError:
            pass


def take_lock(run):
    """The app's one worker: an OS lock held for the process's life, released by the OS when it dies."""
    path = os.path.join(run, "worker.lock")
    fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        os.close(fd)
        return None
    os.ftruncate(fd, 0)
    os.write(fd, str(os.getpid()).encode())
    return fd


def sibling(address, first):
    """A name beside address, exactly as long: its first letter replaced (never the same name)."""
    d, b = os.path.split(address)
    return os.path.join(d, (first if b[:1] != first else "u") + b[1:])


def listen(address):
    if os.name == "nt":
        from multiprocessing.connection import Listener
        listener = Listener(address=address, family="AF_PIPE")
        return lambda: PipeConn(listener.accept()), listener.close
    try:
        os.unlink(address)  # a killed worker's socket: we hold the lock, so nobody serves it
    except FileNotFoundError:
        pass
    # Bound under a temporary name and renamed once listening: the path appears only when a connect can succeed
    # (between bind and listen a client gets "refused" and would take the worker for dead). The name is fixed and as
    # long as the socket's own (we hold the lock, so no other worker binds it): a longer one, "<socket>.<pid>", did
    # not fit a 101-byte data folder path that the socket itself fits.
    temp = sibling(address, "t")
    remove(temp)
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    old = os.umask(0o177)
    try:
        sock.bind(temp)
    finally:
        os.umask(old)
    sock.listen(16)
    os.replace(temp, address)
    return lambda: SocketConn(sock.accept()[0]), sock.close


def check(args):
    """The install's last step: load the voice and make one sentence, with no sound. Exit 0 and a JSON line."""
    tmp = os.path.join(args.run, "tmp")
    os.makedirs(tmp, exist_ok=True)
    if args.socket and os.name != "nt":
        # The worker's own bind, once, on this data folder's real socket path (a running worker keeps the real name:
        # only the temporary one is bound and removed). A path too long for a socket fails here, not at first use.
        temp = sibling(args.socket, "c")  # not the worker's own temporary name: one may be starting meanwhile
        probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            probe.bind(temp)
            probe.listen(1)
        except OSError as e:
            print(f"the voice socket cannot be made at {args.socket} ({e.strerror or e})", file=sys.stderr)
            return 1
        finally:
            probe.close()
            remove(temp)
    voice = Voices(args.models, args.lang == "ru", tmp)
    t0 = time.monotonic()
    voice.preload()
    why = voice.unavailable(args.lang)
    if why:
        print(why, file=sys.stderr)
        return 1
    loaded = time.monotonic() - t0
    path = voice.synth(SAMPLE_TEXT[args.lang], args.lang, "xenia" if args.lang == "ru" else "af_heart", 1.0)
    remove(path)
    print(json.dumps({"lang": args.lang, "load": round(loaded, 2), "total": round(time.monotonic() - t0, 2)}))
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(prog="speak_worker")
    p.add_argument("--run", required=True)
    p.add_argument("--socket")
    p.add_argument("--models", required=True)
    p.add_argument("--player", default="[]")
    p.add_argument("--ru", action="store_true")
    p.add_argument("--max-age", type=float, default=60.0)
    p.add_argument("--fake-voice", type=float, default=None)  # tests: seconds of silence per word
    p.add_argument("--fake-log")  # tests: every piece played, one JSON line each
    p.add_argument("--check", action="store_true")
    p.add_argument("--lang", default="en")
    p.add_argument("--log")  # speak.log, the event log (never the text)
    p.add_argument("--record")  # checks against the real app: pieces written there as wav files, never played
    p.add_argument("--record-switch")  # the file that turned it on: a piece is written only while it is there
    args = p.parse_args(argv)
    if args.check:
        return check(args)
    os.makedirs(args.run, exist_ok=True)
    LOG["path"] = os.path.join(args.run, "worker.log")
    lock = take_lock(args.run)
    if lock is None:
        return EXIT_LOCKED
    tmp = os.path.join(args.run, "tmp")
    os.makedirs(tmp, exist_ok=True)
    for name in os.listdir(tmp):  # pieces a killed worker left behind
        remove(os.path.join(tmp, name))
    os.environ["TORCH_HOME"] = os.path.join(args.run, "torch")  # nothing of torch's in the person's home

    fake_log = None
    if args.fake_log:
        log_lock = threading.Lock()

        def fake_log(entry):
            with log_lock, open(args.fake_log, "a", encoding="utf-8") as f:
                f.write(json.dumps(entry, ensure_ascii=False) + "\n")

    if args.fake_voice is not None:
        voice = FakeVoice(args.fake_voice, tmp, ru=args.ru)
    else:
        voice = Voices(args.models, args.ru, tmp)
    events = EventLog(args.log)
    # A fake voice never sounds (unit tests); a recorder never sounds either (checks in the real app).
    if args.record:
        clear_dir(args.record)  # a killed worker's recordings
    player = Player([] if args.fake_voice is not None else json.loads(args.player), record=args.record, log=events,
                    switch=args.record_switch)
    server = Server(args, lambda send, broadcast: Queue(voice, player, send, broadcast, args.max_age,
                                                        fake_log=fake_log, log=events))
    events("start", pid=os.getpid())
    try:
        accept, close = listen(args.socket)
    except OSError as e:  # the host shows the last stderr line as the reason
        print(f"the voice socket cannot be made at {args.socket} ({e.strerror or e})", file=sys.stderr)
        return 1
    voice.preload()
    threading.Thread(target=server.queue.run, daemon=True).start()

    def acceptor():
        while not server.stopping.is_set():
            try:
                conn = accept()
            except OSError:
                return
            threading.Thread(target=server.serve_conn, args=(conn,), daemon=True).start()

    threading.Thread(target=acceptor, daemon=True).start()
    # The host closes our stdin when it goes (and a crashed host's pipe reaches EOF): then this worker goes too.
    threading.Thread(target=lambda: (drain(sys.stdin.fileno()), server.stopping.set()), daemon=True).start()
    try:
        print(json.dumps({"op": "listening", "protocol": PROTOCOL, "pid": os.getpid()}), flush=True)
    except OSError:
        pass
    server.stopping.wait()
    server.queue.close()
    time.sleep(0.05)  # the 'done' answers out before the sockets close
    close()
    if os.name != "nt":
        remove(args.socket)
    if args.record:
        clear_dir(args.record)  # recordings are the text as audio: they go with the worker
    events("stop", pid=os.getpid())
    return 0


def clear_dir(path):
    import shutil
    shutil.rmtree(path, ignore_errors=True)


if __name__ == "__main__":
    try:
        code = main()
    except KeyboardInterrupt:
        code = 0
    try:
        sys.stdout.flush()
        sys.stderr.flush()
    except OSError:
        pass
    # os._exit, not sys.exit: the stdin watcher is a daemon thread blocked in a read, and a normal shutdown aborts on
    # its buffer lock ("could not acquire lock ... at interpreter shutdown", SIGABRT; seen on 3.15).
    os._exit(code)
