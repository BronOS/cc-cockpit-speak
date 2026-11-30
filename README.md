# Speak (bronos.speak)

A cc-cockpit plugin that reads Claude's replies aloud, and announces new Inbox items and upcoming meetings, with free
voices that run on your computer: Kokoro for English (Apache 2.0) and Silero for Russian (CC BY-NC 4.0: personal,
non-commercial use only). Optionally, Claude translates what is said into Russian first, while the text on screen stays as
it is.

## What it does

- **Claude's replies, per tab.** Right-click a Claude tab and pick **Read replies aloud**. Each reply in that tab is then
  read in full, after a cleanup for speech: a code block or a table becomes "See the code on screen.", a path becomes
  its file name, and commit ids and URLs are left out. While the switch is on, the tab shows a speaker mark. The mark
  pulses while a reply is read; click it to stop. The next turn in that tab stops the reading, whether it starts from
  your prompt, a room message or a plugin's text. A reply is read for its first 6,000 characters, then "The rest is on
  screen."
  The switch is yours alone. It is off in every new tab, and no plugin, hook, `ccc` command or guest can turn it on.
  The app hands Speak a reply's text only from tabs where the switch is on.
- **New Inbox items.** These need the Inbox plugin, with its inbox service. Each item in the groups you pick (Now by
  default) is announced in one sentence, for example "Mail from Anna Petrova: the contract is signed." Items already
  read, done, snoozed or older than 15 minutes are never announced, nor what was there when Inbox started. Each item
  is said once, however many windows are open. At most 3 are said a minute; the rest become one "And N more in the
  Inbox." when the minute is over.
- **Upcoming meetings** from Google Calendar, N minutes before they start (2 by default; 0 is at the start): "Standup
  in 2 minutes." Only your own meetings are announced: all-day, declined, focus time, out of office and other people's
  calendars are skipped. This needs the Calendar release that marks meetings; an older one counts every event. If the
  window opens late, the sentence says the real time ("started 3 minutes ago"). A meeting that started more than 5
  minutes ago is never announced.
- **One voice for the whole app.** Every window shares one voice process, so two windows never talk over each other,
  and an Inbox item or a meeting is announced once, however many windows are open.

## Install

1. Install Speak from the marketplace and enable it in your projects.
2. Open **Settings › Plugins › Speak** and click **Install**. Speak downloads uv (pinned and checksummed). uv installs a
   private Python 3.12 and the voice packages into Speak's own folder, then the models, each checked by SHA-256. This
   takes about 0.5 GB for English, and **Install Russian** adds about 1.0 GB. Nothing goes into your system, and no
   admin rights are needed. **Remove all** deletes everything the install made.
3. Pick a voice and listen to it with **Play**, set the speed, then switch a tab on from its menu.

Until the voices are installed, the tab menu's switch is greyed out with the reason.

## Settings

All settings are app-wide and live on Speak's settings page:

- **Voices:** the English voice (Heart by default) and the speed. The Russian voices change speed in five steps only,
  and the nearest step is used. Install Russian. Remove all.
- **When to speak:** Pause all, which silences everything at once; new Inbox items and their groups; upcoming
  meetings and how many minutes before.
- **Translation:** off by default. Into Russian, with the model (Haiku, Sonnet, Opus) and the effort you pick, and the
  Russian voice (Xenia by default). Russian becomes available once the Russian voices are installed.

## The Speak panel

The **Speak** panel (a side panel; open it from the panel strip) lists the last 20 things Speak said, from every
window, newest first. A reply is named by its project and tab ("Reply · cc-cockpit / speak-team"), and an Inbox item
or a meeting by its sentence.

- **What is playing** is on top, with how far along it is and about how long is left. **Stop** stops that item
  only; the next one in the queue plays.
- **Repeat** on a row says it again exactly as it was said, on this computer's speakers. A translated reply is
  repeated in Russian with no new Claude call. Repeat works while Pause all is on: you asked for it.
- **A click on a row** opens the full text.
- **Pause all** is the button in the panel's title bar, and the gear beside it opens Speak's settings.

The list lives only in the memory of Speak's voice process. It is never written to disk, the log or the plugin's
storage, and it is empty after the app restarts.

## Translation

When translation is on, everything Speak says is translated first: replies, Inbox items and meetings. The translation
runs on your own Claude login: `claude -p` with no tools, no MCP servers and none of your hooks, plugins, skills or
CLAUDE.md (`--safe-mode --restricted --strict-mcp-config --tools "" --permission-prompts none`). The text goes on
stdin, and the run starts in Speak's own folder, never your project. Before each run Speak checks that your
`claude --help` lists every one of these flags, and refuses to run when one is missing. If a translation fails or
takes over 30 seconds, the English text is said and the status says why. With Haiku, a reply costs about a tenth of a
cent and takes 3 to 8 seconds.

## `ccc speak`

- `ccc speak status` shows the voices (installed, installing, ready or the error), the voice process, the player, what
  is switched on and the last error. Add `--json` for the same facts as JSON.
- `ccc speak stop` stops whatever is playing or waiting to be said, in every window.

## Platforms

- Built and tested on macOS on Apple silicon and Linux x64 desktops.
- The Windows code is written but untested: cc-cockpit has no Windows build yet.
- Other computers, an Intel Mac among them, show "not supported on this computer" and install nothing.
- Sound plays through the system's own player: `afplay` on macOS, `paplay` or else `aplay` on Linux. If neither is
  found on Linux, the page names the package to install.

## Known limitations

- **Desktop only.** A server-mode cockpit says nothing, because the speakers would be the server's.
- **Play in a browser view.** Play on the settings page, used in your own browser view of a desktop cockpit, plays on
  the desktop computer.
- **Closing the voice's window.** When the window that started the voice process closes, the sound stops; the next
  window starts the voice again.
- **Very large replies.** A reply whose Stop payload is over 1 MiB reaches the plugin as nothing, and is not read.

## Licences

- Speak: MIT (`LICENSE`).
- Kokoro and its voices: Apache 2.0.
- Silero `v5_ru` (the Russian voices): CC BY-NC 4.0, for personal, non-commercial use only.

## Development

`npm test` runs `node --test test/`. For checks against the real app, `BRONOS_SPEAK_TEST=1` turns on two seams in
the app's environment. `BRONOS_SPEAK_TEST_CLAUDE=<absolute path>` replaces the `claude` that translations run.
`BRONOS_SPEAK_TEST_PLAYER=<dir>` makes the runtime write each piece as a WAV file instead of playing it. While either
seam is on, `ccc speak status` and the settings page say "test mode". The tests use a fake `claude` (`test/fixtures/fake-claude`) and a stand-in for
the voice runtime, and make no sound.
