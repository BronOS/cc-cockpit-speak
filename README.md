# Speak (bronos.speak)

A cc-cockpit plugin that reads Claude's replies aloud, and announces new Inbox items, upcoming meetings and the tasks
Autopilot picks up, with free voices that run on your computer: Kokoro (Apache 2.0) for English, Spanish, French,
Italian, Portuguese (Brazil) and Hindi, and Silero for Russian (CC BY-NC 4.0: personal, non-commercial use only).
Speak reads each reply as written, in the language it is written in: it tells the language from the text, on this
computer, and picks that language's voice (an announcement, an English sentence, is read in English unless its
subject is mostly Russian or Hindi). Nothing is translated; to hear Russian, ask Claude to answer in Russian.

## What it does

- **Claude's replies, per tab.** Right-click a Claude tab and pick **Read replies aloud**. Each reply in that tab is then
  read in full, in its own language (see Languages below), after a cleanup for speech: a code block or a table becomes
  "See the code on screen." (said in the reply's language), a path becomes its file name, and commit ids and URLs are
  left out. While the switch is on, the tab shows a speaker mark. The mark pulses while a reply is read; click it to
  stop. The next turn in that tab stops the reading, whether it starts from your prompt, a room message or a plugin's
  text. A reply is read for its first 6,000 characters, then "The rest is on screen." in its language.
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
2. Open **Settings › Plugins › Speak** and click **Install** (about 0.5 GB: English and the other Kokoro languages).
   Russian is its own install, about 1 GB more: click **Install** on its row under **Languages**. Nothing goes into
   your system, and no admin rights are needed. **Remove all** deletes everything the install made. What gets
   installed is listed below.
3. Pick a voice for each language and listen to it with **Play**, set the speed, then switch a tab on from its menu.

Until the voices are installed, the tab menu's switch is greyed out with the reason.

## Voices and what gets installed

Everything runs on this computer. Install puts all of it in the plugin's own folder
(`<cockpit data>/plugin-data/_app/bronos.speak/runtime`), nothing in the system:

- uv 0.13.10 (the installer), a private Python 3.12.16, and the voice packages, each pinned by version and SHA-256
  (`worker/requirements-*.txt`, made from the `.in` files beside them; `lib/pins.js` says how and from where);
- English, Spanish, French, Italian, Portuguese (Brazil) and Hindi: Kokoro v1.0 (Apache 2.0), about 0.5 GB, one
  install for all of them (its voices file holds every language);
- Russian, only when you click Install on its row under Languages: Silero v5_ru on PyTorch (CPU build on Linux), about
  1 GB more. Silero's licence is CC BY-NC 4.0: free for personal, non-commercial use.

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
- **Languages:** a voice for each language besides English (Russian, Spanish, French, Italian, Portuguese (Brazil) and
  Hindi), each with Play. The Kokoro languages come with the English install. Russian has its own install (Silero,
  1 GB), offered on its row whenever the English voices are installed and Russian is not. Settings saved by 0.1.x keep
  their voices, speed and switches; their translation choice is ignored and dropped at the next save.

## The Speak panel

The **Speak** panel (a side panel; open it from the panel strip) lists the last 20 things Speak said, from every
window, newest first. A reply is named by its project (as the app names it) and tab ("Reply · cc-cockpit /
speak-team"), and an Inbox item or a meeting by its sentence.

- **What is playing** is on top, with how far along it is and about how long is left. **Stop** stops that item
  only; the next one in the queue plays.
- **Repeat** on a row says it again exactly as it was said (the same text, language, voice and speed), on this
  computer's speakers. Repeat works while Pause all is on: you asked for it.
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
this computer's speakers.

## Languages

Speak does not translate. Each reply is read as written, by the voice of the language it is written in (announcements
below). The language is told from the text itself, on this computer, with no model and nothing sent anywhere (`lib/detect.js`):

- Code blocks, tables, inline code, paths, file names, URLs and commit ids are left out first, so code never votes.
- Russian when at least 30% of the letters are Cyrillic; Hindi when at least 30% are Devanagari (a vowel sign counts
  with its letter). So an announcement with a Russian mail subject ("Mail from Anna Petrova: договор подписан.") is
  read by the Russian voice, which reads the English words acceptably, while an English reply quoting a short Russian
  phrase stays English.
- Otherwise, for a reply, Spanish, French, Italian or Portuguese when the text has at least 2 of that language's common
  short words (a fixed list per language) and at least twice as many as any other language's, English included. A
  word both Spanish and Portuguese use ("está", "nada") counts for both and does not tell the two apart.
- Anything else is English: a short reply ("Done."), a text mixing languages about equally, or another script.

Announcements (Inbox items, meetings, Autopilot) take the script rule alone: their sentences are English templates
("Mail from ...", "Standup in 2 minutes."), so a Spanish mail subject is read by the English voice with the rest of the
sentence, never handed to the Spanish voice; a Russian or Hindi one by that voice, as above.

A reply in a script none of the voices reads (Chinese, say) has nothing left to say once that script is left out, and
is not said at all, as an empty reply.

The cleanup then keeps the letters of that language's script beside Latin ones (both voices read Latin words) and
says the notes Speak adds in that language ("Код на экране.", "El resto está en la pantalla."). Only English gets
words for symbols: "5–20" is "5 to 20", & is "and", a URL is "a link"; in another language the dash and & stay as
written and a URL is left out. "~5" stays approximate in every language: "about 5", "около 5", "unos 5" and so on.
Nothing else is converted: no numbers into words, no transliteration.

A Russian text while the Russian voices are not installed is read by the English voice, which says "the Russian words"
for its Cyrillic (once for a run of Russian sentences and paragraphs), and the status (`ccc speak status`, the settings
page) says the Russian voices are not installed. Right after Russian is installed, the voice process restarts with
the Russian voices; a Russian text that comes in those few seconds is read the same way, and the status says the
Russian voices are not running yet.
The same happens to Cyrillic inside a text read in English, Spanish, French, Italian or Portuguese (in that
language: "las palabras en ruso"); in a Hindi text it is left out.

## `ccc speak`

- `ccc speak status` shows the voices (installed, installing, ready or the error), the voice process, the player, what
  is switched on and the last error. Add `--json` for the same facts as JSON.
- `ccc speak stop` stops whatever is playing or waiting to be said, in every window.
- `speak.log` in the plugin's data folder records what happened to each item: said, queued, dropped and why, played,
  stopped. It names items by id, kind, tab, the text's length and a hash of the announcement key: never the text, the
  label or the key itself. It is capped at 1 MB with one old file kept, and Remove deletes it.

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
- **Nothing is translated.** A reply is read in the language Claude wrote it in. To hear Russian, ask Claude to answer in
  Russian; to hear English, ask for English.
- **The language is guessed from the text.** A short reply in another language than English ("Hecho.") has too few
  words to tell and is read by the English voice; a text mixing languages is read by the voice of the one that clearly
  leads, else English. Only the seven languages above are told apart: another language written in Latin letters
  (German, say) is read by the English voice.
- **Russian words in another language's text.** The Kokoro voices cannot read Cyrillic, so a short Russian name or
  phrase in an English (or Spanish ...) reply, mail or meeting is said as "the Russian words" in that language. A text
  that is at least 30% Cyrillic goes to the Russian voice instead.
- **The other Kokoro languages sound less natural** than the English voices (Kokoro was trained mostly on English):
  listen with Play before you pick one.
- **Proxies.** The install's downloads ignore an HTTPS proxy.
- **Windows (untested).** A sentence already handed to the player may finish after its window closes.
- **A newer reply that says nothing.** A newer reply from the tab that cleans to nothing (only emoji, or a script no
  voice reads) lets the older one finish, as in 0.1.1.
- **Updating with several windows open.** A window still running the older Speak keeps its own voice process; the
  updated windows ask it to go once, and if the old window starts another, they say "an older Speak window is open:
  reload it" until that window is reloaded or closed.

## Licences

- Speak: MIT (`LICENSE`).
- Kokoro and its voices: Apache 2.0.
- Silero `v5_ru` (the Russian voices): CC BY-NC 4.0, for personal, non-commercial use only.

## Development

`npm test` runs the plugin's tests (`node --test test/`); the worker's own tests are `npm run test:worker`
(`python3 -m unittest discover -s worker`: Python 3.10+, a fake voice, no sound).

**Test mode** is for checks and never needed in normal use. A file `test-mode.json` in Speak's data folder
(`<cockpit data>/plugin-data/_app/bronos.speak/`) holding `{ "recorder": true }` makes the voice process write each
piece as a WAV under `test-recordings/` there instead of playing it. The recordings are the text as audio: they are
deleted when the voice process stops and by Remove. Delete the file to turn test mode off. While it is on,
`ccc speak status`, the settings page and the panel say "test mode". The tests use a stand-in for the voice runtime
and make no sound.
