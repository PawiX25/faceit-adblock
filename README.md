# FACEIT AdBlock

Removes ads from the **FACEIT desktop client** on Windows:

- the draggable video ad in the corner of the home page,
- banner / box ad slots and their "Get Premium – remove ads" placeholders,
- the **"Remove ads"** buttons,
- the full-screen video ad (with sound) when you start searching for a match.

No empty boxes are left behind: FACEIT itself stops rendering the ad components.

![Before and after](assets/before-after.png)

## How it works

The desktop client is an Electron wrapper around faceit.com. The site only renders ads when
`adsEnabled = eligible && adBlockNotDetected && …`, and its ad-block check tries to load Google's
IMA SDK (`imasdk.googleapis.com/js/sdkloader/ima3.js`).

`install` adds a one-line hook at the top of the client's `main.js` (inside `resources\app.asar`).
That hook loads `%LOCALAPPDATA%\FACEIT-AdBlock\adblock.js`, which:

1. **Blocks ad hosts inside the client only** (`session.webRequest`). The blocked hosts are the Google Ad
   Manager/IMA stack, Publift Fuse, Blockthrough, and the prebid bidders. Because the IMA probe now fails,
   FACEIT decides an ad blocker is present and skips every ad component.
2. **Hides leftovers with CSS** on faceit.com pages, in case an ad slot still appears.
3. **Survives client updates.** Squirrel installs new versions into a new `app-x.y.z` folder next to the
   running one. The hook patches that folder automatically before the restart.

What it does **not** do:

- it changes nothing system-wide (no hosts file, no proxy, no admin rights),
- it doesn't touch the anti-cheat (`FACEIT AC`) or any `.exe` / `.dll`,
- it doesn't destroy anything: the original header is saved as `app.asar.adblock-backup.json`.

The archive edit itself is small and done in place. The patched `main.js` is appended to the end of the
archive, and the header is rewritten with exactly the same length, so every other file keeps its bytes
and offsets. Electron opens `app.asar` with write sharing, so this works even while the client runs. That
matters for updates: Squirrel starts the new version a few seconds after writing it. The patcher refuses
to touch a client built with Electron's asar-integrity fuse enabled, because that client would not start.

## Install

1. Download this repository (Code → Download ZIP) or `git clone` it.
2. Run **`install.cmd`**. It copies the tool to `%LOCALAPPDATA%\FACEIT-AdBlock`, patches the newest client
   version and restarts FACEIT. If CS2 is running, FACEIT is left alone and the change applies on its next start.

You don't need Node.js. If Node isn't installed, the scripts use FACEIT's own Electron in Node mode.

## Uninstall

Run **`uninstall.cmd`**. It writes the original header back into every patched version. After that you can delete
`%LOCALAPPDATA%\FACEIT-AdBlock`.

Reinstalling FACEIT also removes the patch.

## Command line

```
node adblock.js status      # which client versions are patched
node adblock.js install     # copy to %LOCALAPPDATA%\FACEIT-AdBlock and patch the newest version
node adblock.js uninstall   # restore the original header everywhere
```

FACEIT doesn't have to be closed, but the change applies on its next start. The log file is `%LOCALAPPDATA%\FACEIT-AdBlock\adblock.log`.

## Notes

- Tested with FACEIT client **2.11.3** (Electron 45). If FACEIT changes its frontend and ads come back, open an issue.
- Not affiliated with FACEIT. Modifying the client is probably against FACEIT's terms of service. The tool only
  blocks ads and does not touch the anti-cheat or the game, but **use it at your own risk**.

## Po polsku

Usuwa reklamy z aplikacji FACEIT na Windowsa: przesuwane wideo, banery, przyciski „Usuń reklamy” i pełnoekranowe
wideo z dźwiękiem przy szukaniu meczu.

- Zakładanie: uruchom `install.cmd`.
- Usuwanie: uruchom `uninstall.cmd`.
- Po aktualizacji FACEIT blokada przenosi się sama na nową wersję.
- Antycheat nie jest ruszany, ale to modyfikacja klienta, więc używasz na własne ryzyko.

## License

MIT
