<p align="center"><img src="brand/snapbox-logo.png" width="260" alt="SnapBox Media"></p>

# SnapBox Media

A Chrome, Brave and Edge extension (Manifest V3, Mac, Windows and Linux) that finds sounds, videos, images and video streams (HLS and DASH) on the page you're viewing, lets you preview sounds, and downloads them or saves them to your Google Drive. With the optional **SnapBox Helper** (a small program on your computer that uses yt-dlp and FFmpeg), streams are saved as one MP4 file with live progress, and videos from YouTube and other sites yt-dlp knows can be saved at the quality you pick.

## Install

SnapBox has two parts. Only the first one is needed:

| Part | What it is | Install |
|---|---|---|
| **SnapBox extension** | The popup, the list, the buttons | Load the folder in your browser (below). Nothing else to install. |
| **SnapBox Helper** *(optional)* | A small program on your computer that runs yt-dlp, FFmpeg and Deno for the extension | Only if you want YouTube and other video sites, DASH streams, or one-file MP4s. Double-click an installer once. |

Why a separate program: browsers don't let extensions run programs on your computer, and yt-dlp and FFmpeg are programs. So the helper does that part, and the extension asks it.

### 1. The extension (Mac, Windows, Linux)

Works in Chrome, Brave, Edge and other Chromium browsers.

1. Download this repository: on GitHub, **Code → Download ZIP**. Unzip it (Windows: right-click the ZIP → **Extract All**), for example into your home or Documents folder. Keep the folder: the browser loads the extension from it.
2. Open the extensions page: `chrome://extensions` (Brave: `brave://extensions`, Edge: `edge://extensions`).
3. Turn on **Developer mode** (top right; in Edge, on the left).
4. Click **Load unpacked** and pick the unzipped folder (the one with `manifest.json`).
5. Click the puzzle-piece icon in the toolbar and pin **SnapBox**.

Tabs that were already open before installing need a reload so the page scanner runs in them. After updating the files, press the reload icon on the extension's card.

That's all you need for sounds, images, video files and HLS streams, previews, and Save to Google Drive.

### 2. SnapBox Helper (optional)

| You want to save… | Needs the helper? |
|---|---|
| Sounds, images, video files | No |
| HLS streams (`.m3u8`) | No (the browser joins them; with the helper you get one MP4) |
| DASH streams (`.mpd`) | **Yes** |
| YouTube, Vimeo, TikTok, X, Reddit and other video sites | **Yes** |
| Picture and sound in one MP4 file | **Yes** |

The popup tells you when a page needs it, and **Settings → SnapBox Helper** shows the steps for your computer.

What the installer does, once:

- copies the helper to its own folder (Mac: `~/Library/Application Support/SnapBox`, Windows: `%LOCALAPPDATA%\SnapBox`, Linux: `~/.local/share/snapbox`);
- uses yt-dlp, FFmpeg and Deno if you have them, and otherwise downloads the official builds (about 250 MB in all), each checked against its published checksum. The yt-dlp it downloads keeps itself up to date;
- registers the helper with Chrome, Brave, Edge, Chromium, Vivaldi (and Arc on Mac), so they may start it for SnapBox, and only for SnapBox;
- starts it once to make sure it works.

After that you never start it yourself: the browser starts it in the background when SnapBox needs it, and it quits after 15 minutes with nothing to do. No window stays open and nothing runs at login. The **green dot** next to "N found" in the popup means it's ready. Files are saved in the **SnapBox** folder in your **Movies** folder on a Mac (`~/Movies/SnapBox`), or in your Downloads on Windows and Linux.

#### On a Mac

1. In **Finder**, open the SnapBox folder and double-click **Install SnapBox Helper (Mac)**.
2. If macOS says it can't open the file (it's not from the App Store):
   - **macOS 15 Sequoia or newer:** click **Done**, open **System Settings → Privacy & Security**, scroll down, click **Open Anyway** next to the message, then **Open**.
   - **macOS 14 or older:** right-click the file, choose **Open**, then **Open** again.
3. A Terminal window shows the steps. If macOS offers to install the developer tools (that's how it gets Python), click **Install**, wait, then double-click the file again.
4. When it says **Done**, close the window and reload SnapBox in `chrome://extensions`.

On a Mac the helper saves to `~/Movies/SnapBox`, not Downloads: macOS protects Downloads, and a helper started in the background by the browser can't ask for access, so it would fail with "Operation not permitted". If the folder it was told to use is refused, it switches to `~/Movies/SnapBox` (or `~/SnapBox`) by itself.

#### On Windows (10 and 11)

1. Make sure the SnapBox folder is unzipped (right-click the ZIP → **Extract All**). The installer doesn't work from inside the ZIP.
2. Double-click **Install SnapBox Helper (Windows)**. If Windows says *Windows protected your PC*, click **More info → Run anyway** (the file is a plain text script; you can open it in Notepad to read it first).
3. If Python isn't installed, it offers to install it with winget: press **Y**, wait, then double-click the installer again. Without winget, get Python from <https://www.python.org/downloads/> and tick **Add python.exe to PATH** in its installer.
4. A window shows the steps. When it says **Done**, press a key to close it and reload SnapBox in `chrome://extensions`.

#### On Linux

In a terminal, in the SnapBox folder:

```bash
python3 helper/snapbox_helper.py --install
```

It needs Python 3.8+ and `curl` (both usually there). Then reload SnapBox in `chrome://extensions`.

#### Removing it

Double-click **Uninstall SnapBox Helper (Mac)** or **Uninstall SnapBox Helper (Windows)**, or run `python3 helper/snapbox_helper.py --uninstall`. It removes the helper, its registration with the browsers, and the yt-dlp, FFmpeg and Deno it downloaded. Your saved videos stay. The extension keeps working without it.

## The popup

- **Memory bar** (at the top) shows roughly what the extension is using, and **Clean up** frees it (see below).
- **Tabs: All · Sounds · Videos · Images · Fonts.** All shows sounds, videos and images together; the others one kind each. Fonts are only in their own tab (see [Fonts](#fonts)). The popup opens on All the first time, then remembers the last tab you used. If that tab has nothing on the current page, it opens the tab that does (All when several do) without changing your saved choice; if files turn up later while it's open, it moves to them too, until you pick a tab yourself.
- **Type tags** (PNG · SVG · JPG · MP4 …) appear under the tabs when a tab has more than one file type. Turn on one or more to show only those types; **Show all** turns them off. Download all / Select all follow the tags.
- **Search** filters the current tab by file name, alt text/label, site or extension. Several words must all match.
- **Thumbnails**: images show a thumbnail; videos show the page's poster image, or their first frame. The type badge sits on the thumbnail's corner.
- **Video cards** wear their site's color: YouTube red, Twitch violet, Kick green and so on (the list is `BRANDS` in `popup.js`). Every other video is amber.
- **Click a thumbnail** to preview it in a panel above the list: videos play there with sound and controls, images show large. Click again (or ✕) to close. The panel stays put while the list updates, so playback doesn't restart.
- **▶ Preview** plays a sound right in the popup; press it again (■) to stop.
- **Copy** (⧉) copies the file's address; **Open** (↗) opens the file in a new tab next to the page, where the browser shows its own player/viewer.
- **Checkboxes** pick files; the footer button becomes **Download selected (n)**. With nothing ticked it's **Download all**. **Select all** ticks everything currently shown.
- **Hide <100 KB** hides tiny clips like UI sounds (files of unknown size stay visible).
- **Save to Drive** (Google Drive logo, on each row and in the footer) uploads to your Google Drive. See [Save to Google Drive](#save-to-google-drive).
- **Rescan** scans the page again; **Clear** empties this tab's list. The gear opens **Settings**.
- **Sound only** at the end of a video's quality menu saves just the sound, as MP3 or M4A (with SnapBox Helper). See [Save the sound only](#save-the-sound-only).
- **✂ Part** under a video's name saves only a part of it, from one time to another (with SnapBox Helper). See [Save only a part](#save-only-a-part-of-a-video).
- A **green dot** next to the count means SnapBox Helper is running (hover it for details, click it for its settings). See [SnapBox Helper](#snapbox-helper).

The toolbar badge counts sounds on the current tab. Lists reset when the tab goes to a new page.

Brave (and Chrome) only let video play after a click, so previews start on click, not on hover.

## Fonts

The **Fonts** tab lists the page's web fonts, grouped by family (A to Z) and sorted by weight, each with a live sample.

- **Family** downloads every file listed under that family; its checkbox ticks them all. Files are saved as `SnapBox Fonts/Inter/Inter-700-latin.woff2` in your Downloads.
- Only fonts the page has loaded are listed. **Show all files** adds the others its stylesheets name: other alphabets, weights and formats.
- **Variable 100–900** is one file that covers all those weights.
- **Every download asks for the type** (a font, a family, Download all, or Drive):
  - **TTF** or **OTF**: files you can install on a Mac or Windows PC. WOFF and WOFF2 are converted, in the browser, without SnapBox Helper. The letter shapes stay the same.
  - **The original web file**, usually WOFF2, which many desktop apps can't open.
  - Fonts with TrueType outlines can be saved with either ending. Fonts with CFF outlines (true OTF) can't become TTF: the menu leaves TTF out, and in a group download they're saved as OTF.
- A file may hold only some characters, and converting doesn't add any. When a site splits a family by alphabet, the files can share one internal name, and your computer may treat them as duplicates.
- **Not listed:** fonts written into the stylesheet itself (`data:`), fonts installed on your computer, and fonts from subscription services such as Adobe Fonts.
- Check a font's license before using it: many web fonts are licensed only for the site.

SnapBox reads `@font-face` rules on the page. Stylesheets from another site (Google Fonts) can't be read there, so the background worker fetches them, without cookies.

## Pick from the page (the wand)

Click the **wand** at the top of the popup, then click something on the page: a picture, a video, a play button, or a card with a background image.

- While picking, a purple outline shows what SnapBox will take, with its name. The pointer turns into a crosshair, and clicks don't open links or start players.
- Click, and SnapBox opens with that file **ticked** on the All tab, ready for **Download selected** or **Drive**. If your browser won't open the popup by itself, a note on the page says to click the SnapBox icon. The file is ticked when you do.
- Clicking on text or empty space shows "No sound, video or image here", and picking carries on. **Esc** or **Cancel** stops.
- It looks through overlays (a clear layer over a video), wrappers (a play button whose sound is set on its player), `<picture>` and `srcset` (takes the largest), linked originals, and background images.
- **Streamed players** (the video comes in pieces, like on Pinterest) are matched to what SnapBox found for them: the whole file if the site also has one, or the stream itself. If SnapBox hasn't found it yet, let the video play a moment and try again.
- It doesn't work on pages SnapBox can't read, like `brave://` pages or the Web Store. If the page was open before you installed or reloaded SnapBox, reload the page first.

## Streamed videos (HLS and DASH)

Many sites (Pinterest, news and course sites) don't play one video file. The player reads a playlist (HLS `.m3u8`) or manifest (DASH `.mpd`) and loads the video in short pieces, often in several qualities. SnapBox reads it and saves the video as one file.

- **How streams are found:** from the network once the video starts playing, and from the page itself: a `<video>` or `<source>` whose address is a `.m3u8`/`.mpd`, and manifest addresses in the page's attributes or script data (including JSON-escaped `https:\/\/…`). Each stream is checked before it's listed.
- Each stream is one row named after the page, tagged **HLS** or **DASH**, with its length. The small pieces the player loads (`video_720p_12.m4v`, `segment-5.ts`…) are hidden once SnapBox has the stream itself, so the list stays short.
- **Quality:** when the stream offers several, a menu on the row (`1080p ▾`) lists them; hover an entry for its size and bitrate. The best is used unless you pick another, and your choice applies to **Download**.
- **With SnapBox Helper running**, Download sends the stream to it: yt-dlp saves it as **one MP4** (picture and sound together). The button shows the progress (`42% · Stop`), and the **Helper downloads** panel above the list shows each download with its speed and time left. When it's done the button turns green and says **Show**: click it (or the folder icon in the panel) to see the file in Finder. **Clear finished** empties the panel; the files stay.
- **Without the helper**, HLS streams are joined in the browser, and DASH streams can't be downloaded (the button says why).

## YouTube and other video sites (with the helper)

Some sites never load a stream file SnapBox could see: YouTube, for one, fetches its video in small pieces of one big file. yt-dlp knows those sites (YouTube, Vimeo, Dailymotion, TikTok, X, Reddit, SoundCloud and many more), so SnapBox asks it about the page itself.

This needs the optional [SnapBox Helper](#2-snapbox-helper-optional). Without it, the popup shows a note on these sites with a link to the install steps; everything else keeps working.

1. Open the video's page, for example a YouTube video.
2. Open the SnapBox popup. With SnapBox Helper installed, a row for the page appears at the top: first **Looking…** while yt-dlp reads the page (a few seconds), then the video's title, picture, length and a **quality menu** with what the site offers (for YouTube often 2160p down to 144p).
3. Pick a quality and click **Download**. The progress shows on the button and in the **Helper downloads** panel, and the video is saved in **~/Movies/SnapBox** (Mac) or **~/Downloads/SnapBox** (Windows, Linux) as one MP4 with picture and sound.

Notes:

- SnapBox prefers H.264 video, which every Mac and phone plays. Above 1080p, YouTube offers only VP9 or AV1: those save as MP4 when the codec allows it, otherwise as WebM or MKV (open them with VLC or IINA).
- Only the one video is saved, even when the page is part of a playlist.
- You can save just a part of it: see [Save only a part](#save-only-a-part-of-a-video).
- Not saved: DRM-protected videos, live streams, and videos only for signed-in viewers (private, members-only, age-restricted). SnapBox never sends your cookies or passwords.
- Pages of sites yt-dlp doesn't know get no row: nothing changes there.
- Save only videos you have the right to keep: your own, Creative Commons, or ones the owner allows.
- If a site stops working, yt-dlp needs an update: `brew upgrade yt-dlp` (the copy the installer fetched updates itself).

## Save the sound only

With SnapBox Helper, the quality menu on a video row (YouTube and other sites, HLS and DASH streams, whole video files) ends with **Sound only**:

- **♪ MP3** plays everywhere (best quality, variable bitrate).
- **♪ M4A** (AAC) is smaller and usually keeps the site's original sound without re-encoding.

Pick one, then click **Download**. The file is saved in the helper's SnapBox folder with the video's name, for example `Big Buck Bunny.mp3`. It works with [✂ Part](#save-only-a-part-of-a-video) too, to keep just a song or a quote. FFmpeg does the conversion; the installer gets it if it's missing.

## Save only a part of a video

With SnapBox Helper, video rows (YouTube and other sites, HLS and DASH streams, whole video files) have a **✂ Part** button under the name.

1. Click **✂ Part**. A bar opens under the row: **Save only [ 2:00 ] to [ 3:00 ]**.
2. Type where the part starts and ends: `2:05` (minutes:seconds), `1:02:05` (hours:minutes:seconds) or plain seconds. Leave the start empty for the beginning, or the end empty for the end. The bar shows the video's length and checks the times as you type.
3. Pick the quality on the row as usual, then click **Save part** (or press Enter).

The button says **Cutting… · Stop** while it works (yt-dlp doesn't report a percentage for parts), then **Show**. The file is named after the video with the times, for example `Big Buck Bunny (2.00-3.00).mp4`. The cut is exact: FFmpeg re-encodes only around the cut points, so it takes a little longer than a plain download of the same length.

### HLS in the browser (no helper)

- **Download** joins the pieces. The button shows the progress (`37% · Stop`). Click it again to stop. **Drive** works the same way, and the pieces are sent up as they arrive.
- File types:
  - streams made of `.ts` pieces save as **`.ts`**. VLC, Premiere Pro, DaVinci Resolve and most editors open these;
  - streams made of MP4 pieces save as **`.mp4`**;
  - when a stream keeps its sound apart, you get two files: `name.mp4` (picture) and `name (sound).m4a`. Put them together in your editor.

### Not saved, on purpose

These aren't listed, and the helper refuses them too:

- DRM-protected streams (DASH `<ContentProtection>`, HLS with keys) and encrypted HLS (AES keys: the site has locked them);
- live streams (they never end).

Streams that need you to be signed in may fail: SnapBox sends the page as Referer, but never your cookies or passwords.

## SnapBox Helper

`helper/snapbox_helper.py` is a small local server (Python standard library only) that runs yt-dlp for the extension.

- **How it starts:** the installer registers it as a native messaging host (`com.snapbox.helper`) that only SnapBox may call. When SnapBox needs the helper and it isn't answering, the browser runs the registered launcher. The launcher starts the server in the background and exits. The server quits after 15 idle minutes. You can still start it by hand (`python3 helper/snapbox_helper.py`) to watch its output; SnapBox uses whichever copy is running.

- **What it gets** from the extension: the stream or file address, the page as Referer, the browser's User-Agent, a file name and the chosen quality.
- **What it does:** reads an HLS playlist or DASH manifest first and refuses DRM-protected, encrypted and live streams; then runs yt-dlp (its own DRM check stays on), preferring MP4-friendly formats at the chosen height, up to 2 downloads at once (`--parallel`).
- **MP4 when compatible:** picture and sound are merged into MP4. A file that arrives in another container (MKV, TS, MOV…) is rewrapped as MP4 without re-encoding when its codecs fit (H.264, HEVC, AV1 with AAC, MP3, AC-3, E-AC-3, ALAC). Otherwise it's kept as it is (e.g. VP9/Opus WebM), and the panel says why.
- **Names:** after the page title; never overwrites (`Name (2).mp4`). Unfinished pieces live in a hidden `.snapbox-partial` folder that is removed when a download ends or is stopped.
- **Who can use it:** it listens on `127.0.0.1` only. Every request must carry an `X-SnapBox` header, which a web page can't add without the browser asking the helper first (a CORS preflight, which it refuses for anything but SnapBox); any `Origin` must be SnapBox's, and every POST must carry it; and the `Host` must be `127.0.0.1` or `localhost`, so a website's own name pointed at your computer gets nowhere. It answers the extension ID fixed by the `key` in `manifest.json` (`caiiedfbpghbcalapebcbffjbdkbcgjg`). If you fork SnapBox with another key, install it with `python3 helper/snapbox_helper.py --install --extension-id <your ID>` (Settings shows the exact command).
- **Settings → SnapBox Helper:** its status, the folder it saves to, the address (if you started it with another `--port`), and a switch: **Download sends videos and streams to the helper** (on). Off, only DASH streams go to it and everything else is saved by the browser as before.

All options: `python3 helper/snapbox_helper.py --help` (`--install`, `--uninstall`, `--port`, `--dir`, `--parallel`, `--extension-id`, `--yt-dlp`, `--ffmpeg`, `--idle-exit`, `--verbose`). Its log, when SnapBox starts it: Mac `~/Library/Logs/SnapBoxHelper.log`, Windows `%LOCALAPPDATA%\SnapBox\helper.log`, Linux `~/.local/share/snapbox/helper.log`.

**Where the tools come from** (only when you don't have them already; each file is checked against its published SHA-256 and deleted if it doesn't match):

| Tool | What for | Source |
|---|---|---|
| yt-dlp | Reads video pages and streams, downloads them | [github.com/yt-dlp/yt-dlp](https://github.com/yt-dlp/yt-dlp/releases) (standalone build) |
| FFmpeg, FFprobe | Join picture and sound, make MP4s | Mac: [ffmpeg.martin-riedl.de](https://ffmpeg.martin-riedl.de) · Windows, Linux: [github.com/yt-dlp/FFmpeg-Builds](https://github.com/yt-dlp/FFmpeg-Builds/releases) |
| Deno | yt-dlp needs a JavaScript runtime to read YouTube | [github.com/denoland/deno](https://github.com/denoland/deno/releases) |

| Problem | Fix |
|---|---|
| "SnapBox Helper isn't installed" | It's optional. To add it, run the installer for your system (see [Install](#2-snapbox-helper-optional)), then reload SnapBox in `chrome://extensions`. |
| No green dot, though it's installed | Look at the end of the helper's log (above). If you moved or reinstalled Python, run the installer again. |
| "yt-dlp is missing", "FFmpeg missing" or "Deno missing" in Settings | Run the installer again: it fetches what's missing. |
| The installer says it couldn't download something | Check your internet connection (and any proxy or firewall), then run it again. |
| Mac: "can't be opened" / "Apple could not verify" | System Settings → Privacy & Security → **Open Anyway** (macOS 15+), or right-click → **Open** (macOS 14 and older). |
| Mac: "Operation not permitted: …/Downloads/SnapBox" | An older helper: run **Install SnapBox Helper (Mac)** again. It now saves to `~/Movies/SnapBox`, which macOS doesn't block. |
| Windows: "Windows protected your PC" | **More info → Run anyway**. |
| Windows: "Python was not found" | Install Python 3 (the installer offers it, or <https://www.python.org/downloads/> with **Add python.exe to PATH**), then run the installer again. |
| Windows: the browser doesn't start it | Run the installer again (it re-registers the helper), then restart the browser. |
| "SnapBox Helper only answers the SnapBox extension" | Your copy has another extension ID: install with `--extension-id` (see Settings). |
| YouTube: "only for signed-in viewers" | Private, members-only and age-restricted videos can't be saved: SnapBox never sends your cookies. |
| A site stopped working | yt-dlp needs an update. The copy the installer fetched updates itself every few days; if yours is from Homebrew, run `brew upgrade yt-dlp`; on Windows with winget, `winget upgrade yt-dlp`. |

## How files are found

- **Network**: `background.js` watches responses with `webRequest`. Anything served as `audio/*` or `video/*`, or with a media extension (`.mp3`, `.m4a`, `.wav`, `.ogg`, `.flac`, `.mp4`, `.webm`, …), is added to that tab's list. This catches players that load files from script.
- **Page**: `content.js` scans `<audio>`, `<video>`, `<source>`, images and links to media files, and rescans when the page changes, something plays, or an image loads.
- **Hidden addresses**: many players only load a file when you press play, keeping its address in a custom attribute (ZapSplat: `data-mp3="…/sound.mp3"`, or JSON like `data-audio='{"src":…}'`) or in data inside an inline `<script>` (including JSON-escaped `https:\/\/…`). The scanner reads those too, for **audio and video only** (script data is full of image addresses), so such files show up before anything is played. Its name for search comes from the nearest heading.

Some files still only appear after you press play: when a player asks the server for the address at that moment (it isn't anywhere in the page until then), or builds it in code.

### Images at full quality

For each `<img>` the scanner reports the **largest** version the page offers, not the thumbnail on screen:

- the biggest candidate in `srcset` (and in `<picture>` `<source>`s),
- the real address of lazy-loaded images (`data-src`, `data-original`, `data-lazy-src`),
- the link around a thumbnail when it points to an image file (marked **linked original**),
- the page's share image (`og:image` / `twitter:image`).

Images under 64×64 (icons, tracking pixels) are skipped. Images that haven't loaded yet appear once you scroll to them and press **Rescan**. When saving, the extension uses the type the server actually sent, so a ".jpg" that is really WebP is saved as `.webp`.

## How files are downloaded

- **Sounds and images**: many sites refuse files requested without the page as `Referer` (hotlink protection, e.g. ZapSplat answers 404 with an HTML page). `chrome.downloads` can't send a Referer and network rules don't apply to its requests, so the extension fetches the file itself with a short-lived `declarativeNetRequest` rule that sets the Referer, checks it really got the file, then saves it. If the site still refuses, the button says **Failed** (hover for the reason) instead of saving a junk `.html` file.
- **Videos** go straight to disk through `chrome.downloads`, because they can be huge and the method above holds the whole file in memory. That means no Referer, so videos on hotlink‑protected sites may fail.
- **Preview** tries the file directly first (streams, starts fast); if the site refuses, it plays a copy fetched with the Referer.

## Memory bar and Clean up

Chrome doesn't give extensions their exact process memory (`chrome.processes` is dev‑channel only), so the bar adds up what the extension holds:

| Part | What it is |
|---|---|
| **Held files** | Sounds/images fetched and waiting to be saved, plus the current preview (exact bytes) |
| **Lists** | Found files kept for every tab (`chrome.storage.session` usage) |
| **Scripts** | JavaScript memory of the popup, background and helper page, as Chrome reports it (rounded) |

The full bar is 64 MB (or the total, if larger); held files turn amber past half and red past 80%. Hover the bar for details.

**Clean up** stops the preview, frees held files (except any still being written by a download in progress), closes the hidden helper page, and forgets lists for tabs that are already closed. The current tab's list stays.

## Save to Google Drive

The Google Drive button on each row (or **Drive** in the footer, for the selected files or all of them) uploads files into a folder in your Google Drive, **SnapBox** by default.

- While it uploads, the button shows the percentage. Hover it and it turns into a red ■: click to stop. While anything uploads, the footer's **Drive** button becomes **Stop (n)** and stops them all. A stopped file is removed from Drive, not left half-done. Files still waiting their turn (or waiting for Google sign-in) stop too.
- When the upload finishes, the button turns green. Click it to open the file in Drive.
- When it fails, it turns red. Hover to see why, or click to try again.
- **Choose the folder** with the folder button left of **Drive** in the footer:
  - the main **SnapBox** folder;
  - any folder you made with **New folder** (e.g. "Client A"). New uploads go there until you pick another, and the footer button shows its name;
  - **Sort by type**: sounds go to **Sounds**, videos to **Videos**, images to **Images**, fonts to **Fonts**, all inside SnapBox. These folders are made when first needed.

  Folders are made inside your SnapBox folder. SnapBox can't put files in folders you made yourself in Drive, because its permission only covers files and folders it created. Move files afterwards in Drive if you like. If a chosen folder is deleted in Drive, uploads go back to the main folder.
- Uploads carry on after the popup closes. Files go one at a time, in 4 MB pieces, so a large video never sits in memory whole.
- It fetches the file the same way downloads do (with the page as Referer), so hotlink‑protected sounds and images work, and so do videos.

### Connecting (everyone)

1. Click the **gear** in the popup (or right-click the SnapBox icon → **Options**).
2. Click **Connect Google Drive**.
3. Pick your Google account and allow **"See, edit, create and delete only the specific Google Drive files you use with this app"**.

Settings then shows **Connected as you@gmail.com**. Press the Google Drive button on any file. Each person's files go to **their own** Drive; nobody else, including whoever runs SnapBox's Google app, can see them.

> **For now:** SnapBox's Google app is still waiting for Google's approval, so **Connect** only works for accounts the owner has added as test users. Everyone else: use [your own Google app](#your-own-google-app) (Settings → **Use your own Google app**). This notice goes away once the app is published.

That works because SnapBox ships with its own Google app (a client ID in `config.js`) and a fixed extension ID (the `key` in `manifest.json`). If `config.js` is empty (some forks), Settings asks for your own Google app instead: see [Your own Google app](#your-own-google-app) below.

### For the owner: making Connect work for everyone

Do this once in the Google Cloud project that holds SnapBox's client:

1. **Register the fixed redirect URI.** Open <https://console.cloud.google.com/auth/clients>, click your client, and under **Authorized redirect URIs** click **Add URI**. Paste:
   ```
   https://caiiedfbpghbcalapebcbffjbdkbcgjg.chromiumapp.org/
   ```
   Then click **Save**. Every copy of SnapBox has this address, because the `key` in `manifest.json` fixes the extension ID to `caiiedfbpghbcalapebcbffjbdkbcgjg`.
2. **Put the client ID in `config.js`.** Once the app is published (step 3), also set `SNAPBOX_GOOGLE_APP_PUBLIC = true` there, so Settings stops telling people to use their own app. The client ID line is `const SNAPBOX_GOOGLE_CLIENT_ID = '….apps.googleusercontent.com';`. A client ID is public by design (Google shows it to everyone who signs in), so committing it is fine. Never commit the client secret: SnapBox doesn't use one.
3. **Publish the Google app.** Open <https://console.cloud.google.com/auth/audience> and click **Publish app**, then **Confirm**.
   - Until then, only accounts listed under **Test users** can sign in (up to 100).
   - With only the `drive.file` scope, Google doesn't require its security review.
   - Google may ask you to verify the app name and logo on the **Branding** page (<https://console.cloud.google.com/auth/branding>). That's free and takes a few days. Until it's done, people see *"Google hasn't verified this app"* and click **Continue**.
4. **Keep the signing key private.** `keys/snapbox-extension-key.pem` sits next to this folder, not in it. It's only needed to keep the same ID if you publish to the Chrome Web Store. Back it up; never share or commit it.

Uploads count against your project's Drive API limits, which are free and far above what a personal tool uses. Your app's name appears on Google's consent screen, so anyone using a copy of SnapBox sees your app. People can't use it to reach your files: every sign-in is to the person's own account, and `drive.file` only sees files SnapBox uploaded to that account.

### Your own Google app

For forks without a built-in app, or if you'd rather not use it. In Settings, open **Use your own Google app (advanced)**.

1. **Create a project.** Open <https://console.cloud.google.com/projectcreate>, name it (e.g. `SnapBox`) and click **Create**. Make sure it's selected in the project picker at the top.
2. **Turn on the Drive API.** Open <https://console.cloud.google.com/apis/library/drive.googleapis.com> and click **Enable**.
3. **Set up the consent screen.** Open <https://console.cloud.google.com/auth/overview> and click **Get started**:
   - App name `SnapBox`, support email: your Gmail.
   - **Audience: External**.
   - Contact email: your Gmail. Agree to the policy, then **Create**.
4. **Add yourself as a test user.** Open <https://console.cloud.google.com/auth/audience>, then under **Test users** click **Add users**, enter your Gmail and **Save**.
5. **Copy the redirect URI** from Settings → **Use your own Google app** → **1. Redirect URI** → **Copy**.
6. **Create the client.** Open <https://console.cloud.google.com/auth/clients> and click **Create client**:
   - Application type: **Web application**, name `SnapBox`.
   - Under **Authorized redirect URIs**, click **Add URI** and paste the address from step 5.
   - Click **Create**.
7. **Copy the Client ID** (it ends in `.apps.googleusercontent.com`). Ignore the client secret, and don't download the JSON into this folder.
8. **Paste it** into **2. OAuth client ID** in Settings and click **Connect Google Drive**. Google says *"Google hasn't verified this app"*: it's yours, so click **Continue**, then allow access.

### Troubleshooting

- **"redirect_uri_mismatch"** in Google's window: the client is missing the redirect URI exactly as shown (with the trailing `/`).
- **"access_denied" / "not a test user"**: the app is still in Testing. Publish it (owner step 3), or add the account as a test user.
- **Asked to sign in again after a week**: the app is in Testing, where Google expires permission after 7 days. Publishing it stops that.
- **"The Google Drive API is off"**: enable it in the same project as the client.
- **Renamed from Media Fetcher?** Settings keeps the folder name you saved. Change **Folder in your Drive** to `SnapBox` if you want new uploads there.

## Privacy and security

Website, privacy policy and terms: <https://unsameh.github.io/> · [Privacy policy](https://unsameh.github.io/privacy.html) · [Terms](https://unsameh.github.io/terms.html)


- **Your Drive:** the only permission asked for is `drive.file`. The extension can see and change only the files it uploaded itself, never anything else in your Drive.
- **Sign-in:** standard Google OAuth in Google's own window, to *your own* Google account. The extension never sees your password.
  - Each sign-in is checked: the answer must carry the random `state` sent with it, and Google must confirm the token was issued to *your* client ID.
  - No client secret is used or stored.
- **Token:** kept in `chrome.storage.session`, which is memory only, never written to disk, and not readable by the page scanner. It expires within an hour, and a fresh one is fetched quietly. **Disconnect** also revokes it at Google.
- **Where data goes:** files go straight from the website to Google, or to SnapBox Helper on your own computer. There is no other server, no analytics and no tracking. The helper's installer downloads its tools once from the sources listed under [SnapBox Helper](#snapbox-helper), and the yt-dlp it fetched checks GitHub for updates every few days. Settings (client ID, folder name, last tab) stay in the browser's local extension storage.
- **Websites can't drive the extension:** the page scanner can only report what it found. Downloads, previews, uploads and settings answer only to the extension's own pages.

## Sharing it or putting it on GitHub

Everything in this folder is safe to publish:

- `config.js` holds a Google **client ID**, which is public by design.
- The `key` in `manifest.json` is a **public** key: it only fixes the extension ID.
- There are no client secrets, tokens, private keys or personal data.
- The private signing key lives outside the folder, in `../keys/`.
- `.gitignore` also blocks Google credential files (`client_secret*.json`), `*.pem` keys and packed builds, in case one lands here by mistake.

Before pushing, run `git status` and check that only the extension's files are listed.

Things to keep when publishing, so the installers work for people who download the ZIP:

- Commit the four installer files and the `helper/` folder. The `.command` files must stay executable: git records that (`git ls-files -s` shows `100755`), and GitHub's ZIP keeps it.
- Keep `.gitattributes`: the Windows `.bat` files need Windows line endings to run.
- Keep the `key` in `manifest.json`: the helper only answers the extension ID it fixes, so everyone's copy gets the same ID.
- The helper's downloaded tools (yt-dlp, FFmpeg, Deno) are never in the repository: the installer fetches them on each computer.

People who install a copy only click **Connect Google Drive**, once the owner steps above are done.

If you fork SnapBox, put your own client ID in `config.js` and your own `key` in `manifest.json`, or leave `config.js` empty so each person uses their own Google app.

You may want to add a `LICENSE` file (e.g. MIT) so others know what they're allowed to do with it.

## Files

| File | Role |
|---|---|
| `manifest.json` | Permissions: `downloads`, `webRequest`, `storage`, `declarativeNetRequestWithHostAccess`, `offscreen`, `identity` (Google sign-in), `nativeMessaging` (to start SnapBox Helper), access to all sites |
| `background.js` | Network detection (files, HLS and DASH manifests), per-tab lists, badge, downloads with Referer (or to the helper), memory stats and cleanup |
| `drive.js` | Google sign-in, Drive folder, upload list (loaded by `background.js`) |
| `fonts.js` | Reads font families, weights, styles and files out of stylesheets (loaded by `background.js`) |
| `woff.js` | Converts WOFF and WOFF2 fonts to TTF or OTF (loaded by the offscreen page) |
| `vendor/brotli/` | Google's Brotli decoder, unmodified (MIT license), for WOFF2 |
| `shared.js` | Helpers used by the background worker and the offscreen page |
| `config.js` | The built-in Google client ID (public; empty means each person uses their own Google app) |
| `options.html/css/js` | Settings page: Google Drive client ID, folder, connect/disconnect; SnapBox Helper status and address |
| `content.js` | Scans the page for sounds, videos, stream manifests, full-quality images and web fonts |
| `popup.html/css/js` | Tabs, search, preview, selection, downloads, Drive buttons, memory bar |
| `hls.js` | Reads HLS playlists: quality levels, separate sound, encrypted or live, the list of pieces |
| `dash.js` | Reads DASH manifests: quality levels, separate sound, DRM or live |
| `helper.js` | Talks to SnapBox Helper: starting it, status, page lookups (YouTube…), sending downloads, progress, stop, show in Finder (loaded by `background.js`) |
| `helper/snapbox_helper.py` | SnapBox Helper (optional): the local yt-dlp/FFmpeg server, its installer and uninstaller (Python 3.8+, standard library only; Mac, Windows, Linux) |
| `Install SnapBox Helper (Mac).command`, `Uninstall SnapBox Helper (Mac).command` | Mac: double-click once to set up the helper (fetches yt-dlp, FFmpeg and Deno if needed, registers it with your browsers), or to remove it |
| `Install SnapBox Helper (Windows).bat`, `Uninstall SnapBox Helper (Windows).bat` | Windows: the same (also offers to install Python with winget) |
| `.gitattributes` | Keeps Windows line endings in the `.bat` files and Unix ones in the Mac and Python scripts |
| `offscreen.html/js` | Hidden helper page that fetches a file and holds it until it's saved or previewed, and streams uploads to Drive |
| `icons/` | Toolbar icons (made from `brand/`) |
| `brand/` | SnapBox icon (full size) and logo, as PNG |

## Limits

- **Streams:** SnapBox saves unencrypted HLS streams (in the browser or with the helper) and DASH streams (with the helper only). It doesn't save live, encrypted or DRM-protected streams, or byte-range pieces (`?range=…`) by themselves. YouTube and other sites yt-dlp knows are saved from the page's address instead, with the helper (see [YouTube and other video sites](#youtube-and-other-video-sites-with-the-helper)).
- DASH streams can't be sent to Google Drive (only the helper joins their pieces, on your computer).
- **DRM-protected** media (most music and video streaming services) can't be downloaded, and the extension doesn't try.
- **`blob:` URLs** live only inside the page, so they can't be handed to the downloader. Usually the real file also shows up from the network side.
- Sites that want a login or use signed URLs that have since expired can still refuse downloads.
- Thumbnails, the preview panel and **Open** load the file without the page as Referer, so on hotlink‑protected sites they show an empty box or a "doesn't allow playing it here" note (downloading sounds and images still works).
- CSS background images aren't scanned.
- Chrome blocks extensions on `chrome://` pages and the Chrome Web Store.

Only download or upload media you have the right to save.

Google Drive and the Google Drive logo are trademarks of Google LLC. The logo (`icons/google-drive.png`, from Google's own branding images) only labels the Save to Drive buttons. SnapBox isn't made or endorsed by Google.
