# Speak (bronos.speak)

A cc-cockpit plugin that reads Claude's replies aloud, and announces new Inbox items, upcoming meetings and the tasks
Autopilot picks up, with free voices that run on your computer: Kokoro (Apache 2.0) for English, Spanish, French,
Italian, Portuguese (Brazil) and Hindi, and Silero for Russian (CC BY-NC 4.0: personal, non-commercial use only).
Optionally, Claude translates what is said into one of these languages first, while the text on screen stays as it is.

## What it does

- **Claude's replies, per tab.** Right-click a Claude tab and pick **Read replies aloud**. Each reply in that tab is then
  read in full, after a cleanup for speech: a code block or a table becomes "See the code on screen.", a path becomes
  its file name, and commit ids and URLs are left out. While the switch is on, the tab shows a speaker mark. The mark
  pulses while a reply is read; click it to stop. The next turn in that tab stops the reading, whether it starts from
  your prompt, a room message or a plugin's text. A reply is read for its first 6,000 characters, then "The rest is on
  screen."
  The switch is yours alone: no plugin, hook, `ccc` command or guest can turn it on. A new tab starts with it off,
  unless you tick **Turn on in new tabs** under it in the same menu (cockpit 0.30.0 and later). The cockpit keeps that
  choice, and it applies only to the Claude tabs you open yourself. Tabs a plugin or Claude opens (a team's members,
  Autopilot's tabs) still start off, so a team run does not read every member aloud. The app hands Speak a reply's
  text only from tabs where the switch is on.
- **New Inbox items.** These need the Inbox plugin, with its inbox service. Each item in the groups you pick (Now by
  default) is announced in one sentence, for example "Mail from Anna Petrova: the contract is signed." Items already
  read, done, snoozed or older than 15 minutes are never announced, nor what was there when Inbox started. Each item
  is said once, however many windows are open. At most 3 are said a minute; the rest become one "And N more in the
  Inbox." when the minute is over, said by one open window. If that window is closed, paused or restarted then, the
  count is not said; those items were already held back and are not said one by one either.
- **Upcoming meetings** from Google Calendar, N minutes before they start (2 by default; 0 is at the start): "Standup
  in 2 minutes." Only your own meetings are announced: all-day, declined, focus time, out of office and other people's
  calendars are skipped. This needs the Calendar release that marks meetings; an older one counts every event. If the
  window opens late, the sentence says the real time ("started 3 minutes ago"). A meeting that started more than 5
  minutes ago is never announced. Speak reads Calendar's agenda: all of today (up to 100 events) and the first 20 of the
  next 24 hours, so a busy shared calendar does not hide your meeting. A Calendar that does not answer within 10
  seconds is asked again 15 seconds later.
- **Autopilot picking up a task** (needs the Autopilot plugin with its autopilot service): when Autopilot opens a
  Claude tab for an item, "Autopilot is on it: Deploy failed on www." On by default, with its own switch on the
  settings page. Never said for Autopilot's quick actions that open no tab (mark read), nor for an open it was
  refused. Its row in the Speak panel has Go to tab, to the tab Autopilot opened. Without Autopilot, nothing.
- **One voice for the whole app.** Every window shares one voice process, so two windows never talk over each other,
  and an Inbox item or a meeting is announced once, however many windows are open.

## Install

1. Install Speak from the marketplace and enable it in your projects.
2. Open **Settings › Plugins › Speak** and click **Install** (about 0.5 GB: English and the other Kokoro languages;
   Russian, once you pick it under Translation, adds about 1 GB). Nothing goes into your system, and no admin rights are needed. **Remove all** deletes everything the install
   made. What gets installed is listed below.
3. Pick a voice and listen to it with **Play**, set the speed, then switch a tab on from its menu.

Until the voices are installed, the tab menu's switch is greyed out with the reason.

## Voices and what gets installed

Everything runs on this computer. Install puts all of it in the plugin's own folder
(`<cockpit data>/plugin-data/_app/bronos.speak/runtime`), nothing in the system:

- uv 0.13.10 (the installer), a private Python 3.12.16, and the voice packages, each pinned by version and SHA-256
  (`worker/requirements-*.txt`, made from the `.in` files beside them; `lib/pins.js` says how and from where);
- English, Spanish, French, Italian, Portuguese (Brazil) and Hindi: Kokoro v1.0 (Apache 2.0), about 0.5 GB, one
  install for all of them (its voices file holds every language);
- Russian, only when you pick it under Translation: Silero v5_ru on PyTorch (CPU build on Linux), about 1 GB more.
  Silero's licence is CC BY-NC 4.0: free for personal, non-commercial use.

Remove deletes all of it. Every model file is checked by SHA-256 while it downloads; a mismatch stops the install
and names the file.

One voice process serves every window, so windows never talk over each other. It runs while the window that started
it is open; when that window closes, what was being read stops, and the next window starts a new one.

onnxruntime's telemetry is switched off (`ORT_DISABLE_TELEMETRY`); nothing is sent anywhere. Everything is written
in the plugin's folder, except the voice socket of a data folder whose path is too long for one (past 103 bytes): it
then goes in a private folder of its own in the temp dir, which Remove deletes.

## Settings

All settings are app-wide and live on Speak's settings page:

- **Voices:** the English voice (Heart by default) and the speed. The Russian voices change speed in five steps only,
  and the nearest step is used. Remove all.
- **When to speak:** Pause all, which silences everything at once; new Inbox items and their groups; upcoming
  meetings and how many minutes before; Autopilot picking up a task (on by default).
- **Translation:** off by default. **Translate into** English, Russian, Spanish, French, Italian, Portuguese (Brazil) or
  Hindi, with the model (Haiku, Sonnet, Opus) and the effort you pick. Under it is the voice of the language you
  picked, with Play. The Kokoro languages come with the English install. Russian has its own install (Silero, 1 GB),
  offered on its row once you pick it; until it is installed, the original text is spoken. Settings saved before the
  languages were a choice keep their Russian pick and voices.

## The Speak panel

The **Speak** panel (a side panel; open it from the panel strip) lists the last 20 things Speak said, from every
window, newest first. A reply is named by its project (as the app names it) and tab ("Reply · cc-cockpit /
speak-team"), and an Inbox item or a meeting by its sentence.

- **What is playing** is on top, with how far along it is and about how long is left. **Stop** stops that item
  only; the next one in the queue plays.
- **Repeat** on a row says it again exactly as it was said, on this computer's speakers. A translated reply is
  repeated in its language with no new Claude call. Repeat works while Pause all is on: you asked for it.
- **Go to tab** (the arrow, on the card and on each reply's row) selects the Claude tab the reply came from, in
  whichever window it is, and brings that window to the front. The reading goes on; your next prompt there stops it,
  as always. A tab closed since shows the arrow greyed out ("This tab is closed"). Inbox items and meetings have no
  tab. To know which tabs are still open, Speak sees every window's Claude tabs (their names and status only; the
  "all windows" line on its row in Settings › Plugins).
- **A click on a row** opens the full text.
- **Pause all** is the button in the panel's title bar, and the gear beside it opens Speak's settings.

The list lives only in memory, in Speak's voice process and in each open window: never on disk, in a log or in the
plugin's storage. It outlives a restart of the voice process (the window that started it closing, the Russian voices
being installed, a crash) and is gone when the app quits or the voices are removed. Repeat plays that copy again on
this computer's speakers; a translated reply replays the translation without a new one.

## Translation

When translation is on, everything Speak says is translated first, into the language you picked: replies, Inbox items,
meetings and Autopilot. English is a choice too, for replies written in another language. The translation
runs on your own Claude login: `claude -p` with no tools, no MCP servers and none of your hooks, plugins, skills or
CLAUDE.md (`--safe-mode --restricted --strict-mcp-config --tools "" --permission-prompts none`), and no session kept
(`--no-session-persistence`). The text goes on stdin between `<text>` and `</text>` (a `</text>` inside it is
written `</ text>`, so it cannot end the text early), and the run starts in Speak's own folder, never your project.
Before each run Speak checks that your `claude --help` lists every flag the run uses, and refuses to run when one is
missing. The prompt asks for all of the text, from its first sentence to its last, ordinary words translated and
every negation kept; the Russian one also says how the voice wants names (in Cyrillic) and each kind of number (in
words). It was tested blind on 20 real replies. For a voice that reads only its own script (Russian, Hindi), a
reminder follows the text: the answer must hold no Latin letter and no digit. For Russian, a sentence that still has
one waits for a second, short call, the word map: it answers only how each such word is said, and Speak puts those
spoken forms in place of exactly those words (a form in Latin letters or digits, longer than a reading of its word
can be, or for a number not in number words, is not taken; when
the call fails the sentence is said as it was, and the voice skips what it cannot read).

- **A long reply is translated in two parts and read sentence by sentence.** Claude thinks before its first word,
  longer the longer the text (about 20 seconds on 2,200 characters), so a reply of 600 characters or more is cut in
  two: a head of its first paragraphs, until about 300 characters (never past 700; a longer first paragraph is cut at
  a sentence end by 500), and the rest. Both are translated at once, each by its own run; the voice reads the head
  sentence by sentence as it is written (`--output-format stream-json --verbose --include-partial-messages`), then
  the rest, which is usually done by then. Smaller parts were faster still but measured worse: they translated less
  faithfully. A line that starts with a lowercase letter (a list's item) stays with the line before it. The
  `claude --help` check runs once per reply.
- **At most four translations run at once** in a window, replies, word maps and announcements together; more wait
  their turn, first come, first served. A newer reply from the tab, its next turn, a stop, Pause all and `ccc speak
  stop` end every part of the reply, running or waiting.
- **Before the first sentence:** if none is handed to the voice within 30 seconds of the reply's end (a wait for a
  free run and the word map count), or the head fails, the original text is said by the English voice and the status
  says why.
- **After reading began:** a rest that fails is tried once more; failing again, the reading stops after the head. The
  reading also stops when the voice has said all it got and nothing new comes for a minute; a part still being
  written while the voice reads on is waited for (each part fails after 60 seconds with no new text). The status says
  why.
- **Inbox items, meetings and Autopilot** are one sentence: translated whole, then said. One that fails or takes over
  30 seconds is said in English, with the reason in the status.
- A translation that runs past three times the length of its source (for a reply, each part, counted from at least
  300 characters so a short head with a version in it is not cut) is cut at a sentence; the reply's last part, or a
  translation said whole, then ends with "the rest is on screen" in that language.
- The reply's row in Recent holds the whole translation, in order; Repeat says it again with no Claude call.

Measured with Haiku into Russian on 2026-11-30: a short reply (about 100 characters) costs a few thousandths of a cent
and its first sentence is said after 1 to 2 seconds. Three real replies of 2,200 to 2,500 characters, three runs each:
the first sentence after 4 to 7 seconds (16 to 26 seconds as one call), the voice never waiting after it, no Latin
word left, and a word map in six of the nine runs. Each cost $0.0018 to $0.0044 (3,100 to 7,500 output tokens, most of
it Claude thinking, which Speak cannot turn off; 3,000 to 3,900 tokens read from cache), against $0.0023 to $0.0035
for the same reply as one call.

## `ccc speak`

- `ccc speak status` shows the voices (installed, installing, ready or the error), the voice process, the player, what
  is switched on and the last error. Add `--json` for the same facts as JSON.
- `ccc speak stop` stops whatever is playing or waiting to be said, in every window.
- `speak.log` in the plugin's data folder records what happened to each item: said, queued, dropped and why, played,
  stopped, and when a reply read as its translation streams stopped taking text and why. It names items by id, kind, tab, the text's length and a hash of the announcement key: never the text, the
  label or the key itself. It is capped at 1 MB with one old file kept, and Remove deletes it. Translations are in the plugin's own log (`ccc plugin logs bronos.speak`): a start and
  an end line each, with the model, the result and the time (for a reply, its number of parts, the time to its first
  sentence and how many word maps ran, too), never the text.

## Platforms

- Supported: macOS 14+ on Apple silicon and Linux x64 (glibc 2.28+) desktops.
- The Windows path is written but untested: cc-cockpit has no Windows build yet.
- Other computers, an Intel Mac among them, show "not supported on this computer" and install nothing.
- Sound plays through the system's own player: `afplay` on macOS; on Linux `paplay` (pulseaudio-utils), else `aplay`
  (alsa-utils). When neither is there, the settings page says which package to install.

## Known limitations

- **Desktop only.** A server-mode cockpit says nothing, because the speakers would be the server's.
- **Yours only.** Speak is never shown to guests: its panel answers only your own views, since it holds every
  project's replies and mail and Repeat plays on your speakers.
- **Play in a browser view.** Play on the settings page, used in your own browser view of a desktop cockpit, plays on
  the desktop computer.
- **Closing the voice's window.** When the window that started the voice process closes, the sound stops; the next
  window starts the voice again.
- **A crash of the voice process.** While it restarts, replies and announcements that come in are not said; the
  error shows in the Speak panel and on the settings page.
- **Very large replies.** A reply whose Stop payload is over 1 MiB reaches the plugin as nothing, and is not read.
- **Russian words with translation off.** The English voice cannot read Cyrillic, so with translation off a Russian
  name or subject (in a reply, a mail or a meeting) is said as "the Russian words". Pick Russian or English under
  Translate into to hear it.
- **The other Kokoro languages sound less natural** than the English voices (Kokoro was trained mostly on English):
  listen with Play before you pick one.
- **Proxies.** The install's downloads ignore an HTTPS proxy.
- **Windows (untested).** A sentence already handed to the player may finish after its window closes.
- **Stop and Pause all in another window.** A translation already running in another window stops at its next
  hand-over to the voice, not at once (nothing new starts there, and nothing more of it is said).
- **A newer reply that says nothing.** A newer reply from the tab that cleans to nothing (only code, say) lets the
  older one finish, as in 0.1.1.
- **Announcements while a translated reply waits.** Each announcement that cuts in restarts the waiting reply's
  one-minute bound, so a run of them can keep a reply whose translation hung open longer.
- **Closing a window that does not run the voice.** If its connection to the voice process is backed up, its stop
  can be lost, and its reply then plays what it has.
- **Word map details.** "1,000" is read as two numbers and "C++" leaves its "++"; a word that comes several times
  gets one spoken form, in one grammatical case.
- **Headings and retries.** A translated heading with no full stop runs into the next sentence with no pause. A part
  of a long reply that failed slowly is retried, but the retry rarely comes in time to save the reply.

## Licences

- Speak: MIT (`LICENSE`).
- Kokoro and its voices: Apache 2.0.
- Silero `v5_ru` (the Russian voices): CC BY-NC 4.0, for personal, non-commercial use only.

## Development

`npm test` runs the plugin's tests (`node --test test/`); the worker's own tests are `npm run test:worker`
(`python3 -m unittest discover -s worker`: Python 3.10+, a fake voice, no sound). `node
scripts/translate-stream-check.js <file>...` runs a reply's translation in pieces against the real `claude` (Haiku
into Russian by default), as the host does, and prints when each sentence arrived, the first sound and the longest
silent gap of a voice reading 14 characters a second, and the tokens (`--whole` translates in one run instead,
`--runs N` repeats, `--quiet` leaves the text out).

**Test mode** is for checks and never needed in normal use. A file `test-mode.json` in Speak's data folder
(`<cockpit data>/plugin-data/_app/bronos.speak/`) holding `{ "recorder": true }` makes the voice process write each
piece as a WAV under `test-recordings/` there instead of playing it. The recordings are the text as audio: they are
deleted when the voice process stops and by Remove. Delete the file to turn test mode off. While it is on,
`ccc speak status`, the settings page and the panel say "test mode". There is no switch
for the `claude` a translation runs: the real app always runs the real one. The tests use a fake `claude` (`test/fixtures/fake-claude`) and a stand-in for
the voice runtime, and make no sound.
