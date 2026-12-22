#!/usr/bin/env python3
"""
SnapBox Helper: saves videos and streams for the SnapBox extension with
yt-dlp and FFmpeg, on your own computer.

The extension finds videos and streams (HLS .m3u8, DASH .mpd) on the page you
are viewing. When you press Download, it sends the address here; this program
runs yt-dlp to save it as one file (MP4 when the codecs allow) and reports the
progress back to the popup.

    python3 snapbox_helper.py                 # ~/Movies/SnapBox on a Mac, else ~/Downloads/SnapBox
    python3 snapbox_helper.py --dir ~/Videos/SnapBox --port 47823

Safety:
  * It listens on 127.0.0.1 only, and answers only the SnapBox extension. Every
    request must carry an X-SnapBox header, which a web page can't add to a
    request here without asking first (a CORS preflight, which is refused);
    any Origin must be the extension's, and every POST must carry it; and the
    Host must be 127.0.0.1 or localhost (so a website's own name, pointed at
    this computer, gets nowhere).
  * It never bypasses DRM, encryption or logins. DRM-protected, encrypted and
    live streams are refused before anything is downloaded, yt-dlp's own DRM
    check stays on, and no cookies or passwords are ever passed to yt-dlp.
  * Files are only written inside the chosen folder, under names it makes
    safe itself.

Needs Python 3.8+ (the one macOS ships is fine) and yt-dlp; FFmpeg for streams
with separate sound and for MP4 conversion. Nothing else: standard library only.

Usually you never start it yourself. Install it once: double-click
"Install SnapBox Helper (Mac).command" or "Install SnapBox Helper (Windows).bat",
or run: python3 snapbox_helper.py --install. It copies itself to
~/Library/Application Support/SnapBox (Mac) or %LOCALAPPDATA%\SnapBox
(Windows), fetches yt-dlp, FFmpeg and Deno if you don't have them, and
registers itself with your browsers (native messaging). From then on
SnapBox starts it when needed, and it quits after 15 idle minutes.
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import platform
import signal
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urljoin, urlsplit

VERSION = '1.3.0'
DEFAULT_PORT = int(os.environ.get('SNAPBOX_PORT') or 47823)  # SNAPBOX_PORT: for testing
# The SnapBox extension's fixed ID (from the "key" in its manifest.json).
DEFAULT_EXTENSION_ID = 'caiiedfbpghbcalapebcbffjbdkbcgjg'
# Like the extension: SnapBox doesn't save from these sites, on purpose.
BLOCKED_HOSTS = re.compile(
    r'(^|\.)$', re.I)

MAX_JOBS_KEPT = 60
MAX_BODY = 256 * 1024
MANIFEST_MAX = 8 * 1024 * 1024
WINDOWS = sys.platform.startswith('win')
EXE = '.exe' if WINDOWS else ''
# Windows: tools run without popping up a console window.
NO_WINDOW = {'creationflags': 0x08000000} if WINDOWS else {}  # CREATE_NO_WINDOW

# Where the installed helper lives, with the tools it fetched.
if sys.platform == 'darwin':
    APP_DIR = Path.home() / 'Library' / 'Application Support' / 'SnapBox'
    LOG_FILE = Path.home() / 'Library' / 'Logs' / 'SnapBoxHelper.log'
elif WINDOWS:
    APP_DIR = Path(os.environ.get('LOCALAPPDATA') or Path.home() / 'AppData' / 'Local') / 'SnapBox'
    LOG_FILE = APP_DIR / 'helper.log'
else:
    APP_DIR = Path.home() / '.local' / 'share' / 'snapbox'
    LOG_FILE = APP_DIR / 'helper.log'
if os.environ.get('SNAPBOX_HOME'):  # for testing: everything in one throwaway folder
    APP_DIR = Path(os.environ['SNAPBOX_HOME'])
    LOG_FILE = APP_DIR / 'helper.log'
BIN_DIR = APP_DIR / 'bin'

# Where saved files go. On a Mac, Downloads (like Desktop and Documents) is a
# protected folder: a helper started in the background by the browser can't
# ask for access, so macOS refuses it silently ("Operation not permitted").
# Movies isn't protected, so the Mac default is ~/Movies/SnapBox.
if sys.platform == 'darwin':
    DEFAULT_SAVE_DIR = Path.home() / 'Movies' / 'SnapBox'
else:
    DEFAULT_SAVE_DIR = Path.home() / 'Downloads' / 'SnapBox'
FALLBACK_SAVE_DIRS = [DEFAULT_SAVE_DIR, Path.home() / 'SnapBox']


def folder_problem(folder):
    """Why files can't be saved in folder (None when they can): it must be creatable, listable and writable."""
    try:
        folder.mkdir(parents=True, exist_ok=True)
        next(folder.iterdir(), None)  # macOS privacy blocks listing even when the folder exists
        probe = folder / '.snapbox-write-test'
        probe.write_text('ok')
        probe.unlink()
        return None
    except OSError as e:
        return e


def usable_save_dir(preferred):
    """preferred if it works, else the first fallback folder that does (None if none)."""
    for folder in [preferred] + [d for d in FALLBACK_SAVE_DIRS if d != preferred]:
        if folder_problem(folder) is None:
            return folder
    return None
OWN_YTDLP = BIN_DIR / f'yt-dlp{EXE}'
NATIVE_HOST = 'com.snapbox.helper'
IDLE_EXIT = 15 * 60  # an auto-started helper quits after this long with nothing to do
if WINDOWS:
    EXTRA_PATH = [str(BIN_DIR), str(Path(os.environ.get('LOCALAPPDATA') or '.') / 'Microsoft' / 'WinGet' / 'Links')]
else:
    EXTRA_PATH = [str(BIN_DIR), '/opt/homebrew/bin', '/usr/local/bin', str(Path.home() / '.local/bin'),
                  str(Path.home() / '.deno' / 'bin')]

# MP4 holds these codecs (and QuickTime, Photos and editors open them).
MP4_VIDEO = {'h264', 'hevc', 'av1', 'mpeg4'}
MP4_AUDIO = {'aac', 'mp3', 'ac3', 'eac3', 'alac'}
AUDIO_EXTS = {'.m4a', '.mp3', '.aac', '.opus', '.ogg', '.oga', '.flac', '.wav', '.weba'}


def log(*parts):
    print(time.strftime('%H:%M:%S'), *parts, flush=True)


# ---------- finding yt-dlp and FFmpeg ----------

def search_path():
    parts = os.environ.get('PATH', '').split(os.pathsep)
    return os.pathsep.join([p for p in parts if p] + [p for p in EXTRA_PATH if p not in parts])


def find_ytdlp(explicit):
    if explicit:
        return [explicit]
    found = shutil.which('yt-dlp', path=search_path())  # Homebrew's, or the one we fetched
    if found:
        return [found]
    try:
        import yt_dlp  # noqa: F401  (installed with pip into this Python)
        return [sys.executable, '-m', 'yt_dlp']
    except ImportError:
        return None


def tool_version(cmd, pattern=None):
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=30,
                             env=child_env(), **NO_WINDOW).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    if not out:
        return None
    first = out.splitlines()[0]
    if pattern:
        m = re.search(pattern, first)
        return m.group(1) if m else first[:40]
    return first[:40]


def child_env():
    env = dict(os.environ)
    env['PATH'] = search_path()
    env['PYTHONUNBUFFERED'] = '1'
    env['PYTHONIOENCODING'] = 'utf-8'
    return env


# ---------- names ----------

def safe_name(text):
    """A file name stem that is safe on macOS, Windows and Linux."""
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f\x7f]', '_', str(text or ''))
    name = re.sub(r'\s+', ' ', name).strip(' .')
    return name[:120].strip(' .') or 'video'


class Names:
    """Hands out file stems no other file (or running download) uses."""

    def __init__(self, folder):
        self.folder = folder
        self.taken = set()
        self.lock = threading.Lock()

    def reserve(self, title):
        stem = safe_name(title)
        with self.lock:
            existing = {p.name.lower() for p in self.folder.iterdir()} if self.folder.exists() else set()
            n = 1
            cand = stem
            while cand.lower() in self.taken or any(e.startswith(cand.lower() + '.') for e in existing):
                n += 1
                cand = f'{stem} ({n})'
            self.taken.add(cand.lower())
            return cand

    def release(self, stem):
        with self.lock:
            self.taken.discard(stem.lower())


# ---------- reading a stream before saving it ----------

class Refused(Exception):
    """A stream SnapBox won't save (DRM, encrypted, live) or can't reach."""


def fetch_text(url, headers):
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=20) as res:
            data = res.read(MANIFEST_MAX + 1)
            final_url = res.geturl()
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            raise Refused(f'The site refused the stream (HTTP {e.code}): it needs a login or '
                          'permission SnapBox doesn\'t have.')
        raise Refused(f'The site refused the stream (HTTP {e.code}).')
    except (urllib.error.URLError, OSError) as e:
        raise Refused(f'Could not reach the stream: {getattr(e, "reason", e)}')
    if len(data) > MANIFEST_MAX:
        raise Refused('The stream\'s playlist is too large.')
    return data.decode('utf-8', 'replace'), final_url


def hls_keys(text):
    return [m.group(1).upper() for m in re.finditer(r'#EXT-X-(?:SESSION-)?KEY:.*?METHOD=([A-Z0-9-]+)', text)]


def check_hls(url, headers):
    text, url = fetch_text(url, headers)
    if '#EXTM3U' not in text[:1024]:
        raise Refused('That address isn\'t an HLS playlist.')
    if any(k != 'NONE' for k in hls_keys(text)):
        raise Refused('This stream is encrypted (locked by the site). SnapBox doesn\'t save it.')
    if '#EXT-X-STREAM-INF' in text:
        # A master playlist: read its first quality level too.
        lines = text.splitlines()
        for i, line in enumerate(lines):
            if line.startswith('#EXT-X-STREAM-INF'):
                nxt = next((l.strip() for l in lines[i + 1:] if l.strip() and not l.startswith('#')), None)
                if nxt:
                    text, url = fetch_text(urljoin(url, nxt), headers)
                break
    if any(k != 'NONE' for k in hls_keys(text)):
        raise Refused('This stream is encrypted (locked by the site). SnapBox doesn\'t save it.')
    if '#EXT-X-ENDLIST' not in text and not re.search(r'#EXT-X-PLAYLIST-TYPE:\s*VOD', text):
        raise Refused('This is a live stream. It has no end, so there\'s no file to save.')


def check_dash(url, headers):
    text, _ = fetch_text(url, headers)
    if not re.search(r'<([\w.-]+:)?MPD[\s>]', text):
        raise Refused('That address isn\'t a DASH manifest.')
    if re.search(r'<(\w+:)?ContentProtection[\s>/]', text):
        raise Refused('This stream is DRM-protected (locked by the site). SnapBox doesn\'t save it.')
    if re.search(r'<(\w+:)?MPD[^>]*\btype\s*=\s*["\']dynamic["\']', text):
        raise Refused('This is a live stream. It has no end, so there\'s no file to save.')


def stream_type(job):
    if job.get('stream') == 'page':
        return 'page'
    path = urlsplit(job['url']).path.lower()
    if job.get('stream') == 'hls' or path.endswith('.m3u8'):
        return 'hls'
    if job.get('stream') == 'dash' or path.endswith('.mpd'):
        return 'dash'
    return ''


# ---------- MP4 ----------

def probe_codecs(ffprobe, path):
    try:
        out = subprocess.run(
            [ffprobe, '-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', str(path)],
            capture_output=True, text=True, timeout=60, env=child_env(), **NO_WINDOW).stdout
        streams = json.loads(out or '{}').get('streams', [])
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    return [(s.get('codec_type'), (s.get('codec_name') or '').lower()) for s in streams]


def to_mp4(path, ffmpeg, ffprobe):
    """Rewraps a finished file as MP4 (no re-encoding) when its codecs allow.
    Returns (path, note)."""
    ext = path.suffix.lower()
    if ext == '.mp4' or ext in AUDIO_EXTS:
        return path, ''
    if not ffmpeg or not ffprobe:
        return path, f'kept as {ext[1:].upper()}: FFmpeg isn\'t installed'
    codecs = probe_codecs(ffprobe, path)
    if not codecs:
        return path, ''
    video = [c for t, c in codecs if t == 'video']
    audio = [c for t, c in codecs if t == 'audio']
    if not video:
        return path, ''
    misfits = [c for c in video if c not in MP4_VIDEO] + [c for c in audio if c not in MP4_AUDIO]
    if misfits:
        return path, f'kept as {ext[1:].upper()}: {"/".join(sorted(set(misfits)))} doesn\'t fit in MP4'
    target = path.with_suffix('.mp4')
    n = 1
    while target.exists():
        n += 1
        target = path.with_name(f'{path.stem} ({n}).mp4')
    tmp = path.with_name(f'.{path.stem}.snapbox-remux.mp4')
    try:
        res = subprocess.run(
            [ffmpeg, '-hide_banner', '-v', 'error', '-y', '-i', str(path), '-map', '0:v', '-map', '0:a?',
             '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', str(tmp)],
            capture_output=True, text=True, timeout=3600, env=child_env(), **NO_WINDOW)
        if res.returncode != 0 or not tmp.exists() or tmp.stat().st_size == 0:
            return path, f'kept as {ext[1:].upper()}: MP4 conversion failed'
        os.replace(tmp, target)
        path.unlink()
        return target, ''
    except (OSError, subprocess.SubprocessError):
        return path, f'kept as {ext[1:].upper()}: MP4 conversion failed'
    finally:
        if tmp.exists():
            tmp.unlink()


# ---------- downloads ----------

PROGRESS = re.compile(r'^SBXP (\w+)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|(.*)$')
POSTPROC = re.compile(r'^SBXQ (\w+)\|(.*)$')
BEFORE = re.compile(r'^SBXB ([^|]*)\|(.*)$')
FILE = re.compile(r'^SBXF (.+)$')


def num(text):
    try:
        v = float(text)
        return v if v == v and v >= 0 else None  # drops NaN
    except (TypeError, ValueError):
        return None


class Jobs:
    def __init__(self, cfg):
        self.cfg = cfg
        self.jobs = {}  # id -> dict (public fields) + private fields starting with "_"
        self.lock = threading.Lock()
        self.slots = threading.Semaphore(cfg.parallel)
        self.names = Names(cfg.dir)

    def check_folder(self):
        """Moves saving to a folder that works when the chosen one is refused (macOS privacy, for one)."""
        problem = folder_problem(self.cfg.dir)
        if problem is None:
            return
        folder = usable_save_dir(self.cfg.dir)
        if folder is None:
            raise Refused(f"Can't save in {self.cfg.dir}: {problem}")
        log(f'! {self.cfg.dir} refused ({problem}): saving to {folder} instead')
        self.cfg.dir = folder
        self.names.folder = folder

    # --- public view ---

    def public(self, job):
        return {k: v for k, v in job.items() if not k.startswith('_')}

    def list(self):
        with self.lock:
            return [self.public(j) for j in sorted(self.jobs.values(), key=lambda j: -j['createdAt'])]

    def update(self, job, **fields):
        with self.lock:
            job.update(fields)

    # --- adding ---

    def add(self, raw):
        job = validate(raw)
        now = int(time.time() * 1000)
        job.update({
            'id': uuid.uuid4().hex[:12],
            'sourceUrl': job['url'],
            'state': 'queued',
            'percent': 0,
            'downloaded': None,
            'total': None,
            'totalEstimated': False,
            'speed': None,
            'eta': None,
            'part': 0,
            'parts': 0,
            'postprocessor': '',
            'filename': '',
            'filepath': '',
            'ext': '',
            'size': None,
            'error': '',
            'note': '',
            'createdAt': now,
            'finishedAt': None,
            '_cancel': False,
            '_proc': None,
        })
        with self.lock:
            self.jobs[job['id']] = job
            self.prune()
        threading.Thread(target=self.run, args=(job,), daemon=True).start()
        log('→ queued', job['title'], f'({job["url"][:100]})')
        return self.public(job)

    def prune(self):
        done = [j for j in self.jobs.values() if j['state'] in ('done', 'failed', 'stopped')]
        done.sort(key=lambda j: j['createdAt'])
        while len(self.jobs) > MAX_JOBS_KEPT and done:
            self.jobs.pop(done.pop(0)['id'], None)

    def clear_finished(self):
        with self.lock:
            for jid in [i for i, j in self.jobs.items() if j['state'] in ('done', 'failed', 'stopped')]:
                del self.jobs[jid]

    def get(self, jid):
        with self.lock:
            return self.jobs.get(jid)

    # --- stopping ---

    def cancel(self, jid):
        job = self.get(jid)
        if not job:
            return None
        with self.lock:
            if job['state'] not in ('queued', 'downloading', 'processing'):
                return self.public(job)
            job['_cancel'] = True
            proc = job['_proc']
        kill_tree(proc)
        return self.public(job)

    def stop_all(self):
        with self.lock:
            procs = [j['_proc'] for j in self.jobs.values() if j.get('_proc')]
            for j in self.jobs.values():
                j['_cancel'] = True
        for p in procs:
            kill_tree(p)

    # --- running ---

    def run(self, job):
        stem = None
        tmp = None
        try:
            while not self.slots.acquire(timeout=0.5):
                if job['_cancel']:
                    raise Stopped()
            try:
                if job['_cancel']:
                    raise Stopped()
                self.update(job, state='downloading')
                headers = {'User-Agent': job['userAgent'] or 'Mozilla/5.0'}
                if job['referer']:
                    headers['Referer'] = job['referer']
                kind = stream_type(job)
                if kind == 'hls':
                    check_hls(job['url'], headers)
                elif kind == 'dash':
                    check_dash(job['url'], headers)
                if job['_cancel']:
                    raise Stopped()
                self.check_folder()
                stem = self.names.reserve(job['title'])
                tmp = self.cfg.dir / '.snapbox-partial' / job['id']
                tmp.mkdir(parents=True, exist_ok=True)
                path = self.download(job, stem, tmp, headers)
                self.update(job, state='processing', postprocessor='Remux')
                path, note = to_mp4(path, self.cfg.ffmpeg, self.cfg.ffprobe)
                size = path.stat().st_size if path.exists() else None
                self.update(job, state='done', percent=100, filepath=str(path), filename=path.name,
                            ext=path.suffix[1:].lower(), size=size, note=note, postprocessor='',
                            finishedAt=int(time.time() * 1000))
                log('✓ saved', path, f'({note})' if note else '')
            finally:
                self.slots.release()
        except Stopped:
            self.update(job, state='stopped', finishedAt=int(time.time() * 1000))
            log('■ stopped', job['title'])
        except Refused as e:
            self.update(job, state='failed', error=str(e), finishedAt=int(time.time() * 1000))
            log('✗ refused', job['title'], '-', e)
        except Exception as e:  # noqa: BLE001  (report anything to the popup)
            self.update(job, state='failed', error=str(e) or e.__class__.__name__,
                        finishedAt=int(time.time() * 1000))
            log('✗ failed', job['title'], '-', e)
        finally:
            with self.lock:
                job['_proc'] = None
            if tmp is not None:
                shutil.rmtree(tmp, ignore_errors=True)
                try:
                    tmp.parent.rmdir()  # only when no other download uses it
                except OSError:
                    pass
            if stem:
                self.names.release(stem)

    def download(self, job, stem, tmp, headers):
        cfg = self.cfg
        height = job['height']
        # The chosen height first; then H.264, which every Mac and phone plays (above 1080p
        # sites usually offer only VP9 or AV1); then MP4-friendly files.
        sort = f'res:{height},vcodec:h264,ext:mp4:m4a' if height else 'res,vcodec:h264,ext:mp4:m4a'
        out_template = stem.replace('%', '%%') + '.%(ext)s'
        cmd = cfg.ytdlp + [
            '--ignore-config', '--no-playlist', '--no-mtime', '--no-simulate',
            '--newline', '--progress', '--color', 'never',
            '--progress-template',
            'download:SBXP %(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|'
            '%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|'
            '%(progress.fragment_index)s|%(progress.fragment_count)s|%(info.format_id)s',
            '--progress-template', 'postprocess:SBXQ %(progress.status)s|%(progress.postprocessor)s',
            '--print', 'before_dl:SBXB %(format_id)s|%(height)s',
            '--print', 'after_move:SBXF %(filepath)s',
            '-P', str(cfg.dir), '-P', f'temp:{tmp}', '-o', out_template,
            *(['-f', 'bestaudio/best', '-S', 'ext:m4a' if job.get('audio') == 'm4a' else 'abr',
                '-x', '--audio-format', job['audio'], '--audio-quality', '0']  # sound only (FFmpeg converts)
              if job.get('audio') else ['-S', sort, '--merge-output-format', 'mp4/mkv']),
            '--concurrent-fragments', '4', '--retries', '5', '--fragment-retries', '10',
        ]
        if job.get('audio') and not cfg.ffmpeg:
            raise Refused('Saving the sound only needs FFmpeg: run the helper\'s installer again.')
        if job.get('clip'):
            # Only that part. Cut exactly where asked (re-encodes just around the cuts).
            if not cfg.ffmpeg:
                raise Refused('Saving a part of a video needs FFmpeg: run the helper\'s installer again.')
            start, end = job['clip']
            cmd += ['--download-sections', f'*{start}-{end}', '--force-keyframes-at-cuts']
        if job['stream'] != 'page':  # a page: yt-dlp knows what its site wants
            cmd += ['--add-header', f'User-Agent:{headers["User-Agent"]}']
        if 'Referer' in headers and job['stream'] != 'page':
            cmd += ['--add-header', f'Referer:{headers["Referer"]}']
        if cfg.ffmpeg:
            cmd += ['--ffmpeg-location', str(Path(cfg.ffmpeg).parent)]
        cmd += ['--', job['url']]

        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                text=True, encoding='utf-8', errors='replace', bufsize=1, env=child_env(), **NO_WINDOW,
                                start_new_session=True)
        with self.lock:
            job['_proc'] = proc
        if job['_cancel']:
            kill_tree(proc)

        filepath = None
        error = ''
        last_format = None
        for line in proc.stdout:
            line = line.rstrip('\r\n')
            if not line:
                continue
            m = PROGRESS.match(line)
            if m:
                status, done, total, est, speed, eta, frag, frags, fmt = m.groups()
                if fmt != last_format:
                    last_format = fmt
                    self.update(job, part=min(job['part'] + 1, job['parts'] or 99))
                self.progress(job, status, num(done), num(total), num(est), num(speed), num(eta),
                              num(frag), num(frags))
                continue
            m = POSTPROC.match(line)
            if m:
                if m.group(1) == 'started' and m.group(2) not in ('MoveFiles', 'MoveFilesAfterDownload'):
                    self.update(job, state='processing', postprocessor=m.group(2))
                continue
            m = BEFORE.match(line)
            if m:
                fmt, h = m.groups()
                self.update(job, parts=max(1, fmt.count('+') + 1), height=int(num(h) or 0) or job['height'])
                continue
            m = FILE.match(line)
            if m:
                filepath = m.group(1).strip()
                continue
            if line.startswith('ERROR:'):
                error = clean_error(line)
            if cfg.verbose:
                log('  yt-dlp:', line)
        code = proc.wait()
        if job['_cancel']:
            raise Stopped()
        if code != 0 or not filepath:
            raise RuntimeError(error or f'yt-dlp stopped (exit code {code})')
        path = Path(filepath)
        if not path.exists():
            raise RuntimeError('yt-dlp finished, but the file isn\'t there')
        return path

    def progress(self, job, status, done, total, est, speed, eta, frag, frags):
        if status != 'downloading':
            return
        size = total or est
        if size:
            frac = min(1.0, (done or 0) / size)
        elif frags:
            frac = min(1.0, (frag or 0) / frags)
        else:
            frac = 0.0
        parts = job['parts'] or 1
        part = max(1, job['part'] or 1)
        if parts == 2:  # picture then sound: the picture is most of the bytes
            overall = frac * 0.85 if part == 1 else 0.85 + frac * 0.15
        else:
            overall = (part - 1 + frac) / parts
        # yt-dlp's own ETA is far off for streams in pieces: work it out from the speed.
        if size and speed and done is not None and size > done:
            eta = (size - done) / speed
            if parts == 2 and part == 1:
                eta *= 1.15  # the sound is still to come
        self.update(job, state='downloading', percent=round(overall * 100, 1), downloaded=done,
                    total=size, totalEstimated=not total, speed=speed, eta=round(eta) if eta else None)


class Stopped(Exception):
    pass


def kill_tree(proc):
    """Stops yt-dlp and whatever it started (FFmpeg merging, for one)."""
    if not proc or proc.poll() is not None:
        return
    try:
        if WINDOWS:
            subprocess.run(['taskkill', '/T', '/F', '/PID', str(proc.pid)], capture_output=True, timeout=20, **NO_WINDOW)
        elif hasattr(os, 'killpg'):
            os.killpg(proc.pid, signal.SIGTERM)  # its own session: see start_new_session
        else:
            proc.terminate()
    except (OSError, subprocess.SubprocessError):
        pass


def clean_error(line):
    text = line[len('ERROR:'):].strip()
    text = re.sub(r'^\[[\w:]+\]\s*[^:]{0,80}:\s*', '', text)  # "[generic] abc: " prefixes
    if 'DRM' in text:
        return 'This video is DRM-protected (locked by the site). SnapBox doesn\'t save it.'
    if 'Unsupported URL' in text:
        return 'yt-dlp found no video at this address.'
    return text[:300]


# ---------- checking what the extension sends ----------

# ---------- pages (YouTube and the other sites yt-dlp knows) ----------
# SnapBox sends the address of the page you're on. yt-dlp says whether it
# knows that site and which qualities the video comes in; the popup shows
# that as a row. Saving it is then an ordinary download of the page address.

PAGE_CACHE_SECONDS = 10 * 60
PAGE_LOOKUP_TIMEOUT = 60
SITE_NAMES = {'youtube': 'YouTube', 'tiktok': 'TikTok', 'soundcloud': 'SoundCloud', 'dailymotion': 'Dailymotion',
              'twitter': 'X', 'bilibili': 'Bilibili', 'facebook': 'Facebook', 'instagram': 'Instagram',
              'reddit': 'Reddit', 'twitch': 'Twitch', 'vimeo': 'Vimeo', 'ted': 'TED'}


def site_name(info):
    key = str(info.get('extractor_key') or info.get('extractor') or '').split(':')[0]
    low = key.lower()
    for k, name in SITE_NAMES.items():
        if low.startswith(k):
            return name
    return re.sub(r'(Tab|Clip|Video|Post|Shorts)$', '', key) or 'Video'


def page_summary(info):
    """What the popup needs from yt-dlp's description of a page."""
    if info.get('_type') in ('playlist', 'multi_video') and not info.get('formats'):
        return {'supported': False}  # a channel or playlist page, not one video
    formats = [f for f in info.get('formats') or [info] if f.get('ext') != 'mhtml']  # mhtml: storyboards
    usable = [f for f in formats if not f.get('has_drm')]
    out = {
        'supported': True,
        'ok': True,
        'title': str(info.get('title') or '')[:200],
        'duration': info.get('duration') or 0,
        'thumbnail': info.get('thumbnail') or '',
        'site': site_name(info),
        'webpageUrl': info.get('webpage_url') or '',
        'qualities': [],
        'audioOnly': False,
    }
    if formats and not usable:
        return {**out, 'ok': False, 'error': 'This video is DRM-protected: it can\'t be saved.'}
    if info.get('is_live') or info.get('live_status') in ('is_live', 'is_upcoming', 'post_live'):
        return {**out, 'ok': False, 'error': 'Live streams can\'t be saved. Try again once it has ended.'}
    duration = out['duration'] or 0

    def est_size(f):
        """Bytes: yt-dlp's size, its estimate, or bitrate × duration."""
        size = f.get('filesize') or f.get('filesize_approx')
        if not size and f.get('tbr') and duration:
            size = f['tbr'] * 1000 / 8 * duration
        return int(size or 0)

    sounds = [f for f in usable if f.get('vcodec') == 'none' and f.get('acodec') not in (None, 'none')]
    best_sound = max((est_size(f) for f in sounds), default=0)
    m4a_sound = max((est_size(f) for f in sounds if f.get('ext') == 'm4a'), default=0) or best_sound
    widths = {}
    sizes = {}  # height -> estimated bytes of the saved file (picture + sound)
    for f in usable:
        h = f.get('height')
        if isinstance(h, int) and h > 0 and f.get('vcodec') != 'none':
            widths[h] = max(widths.get(h, 0), f.get('width') or 0)
            size = est_size(f)
            if size:
                if f.get('acodec') in (None, 'none'):
                    size += m4a_sound  # picture only: the sound is added
                sizes[h] = max(sizes.get(h, 0), size)
    out['qualities'] = [{'height': h, 'width': widths[h], 'size': sizes.get(h, 0)}
                        for h in sorted(widths, reverse=True)[:12]]
    # Sound only: MP3 is re-encoded at --audio-quality 0 (about 245 kb/s); M4A keeps the original.
    out['soundSizes'] = {'mp3': int(duration * 245000 / 8) if duration else 0, 'm4a': m4a_sound}
    out['audioOnly'] = not widths and any(f.get('acodec') not in (None, 'none') for f in usable)
    return out


class Pages:
    def __init__(self, cfg):
        self.cfg = cfg
        self.lock = threading.Lock()
        self.cache = {}  # url -> (time, summary)
        self.busy = {}   # url -> Event, while yt-dlp looks at it

    def look(self, url):
        with self.lock:
            hit = self.cache.get(url)
            if hit and time.time() - hit[0] < PAGE_CACHE_SECONDS:
                return hit[1]
            wait = self.busy.get(url)
            if wait is None:
                self.busy[url] = threading.Event()
        if wait is not None:  # the popup asked again while yt-dlp is still looking
            wait.wait(PAGE_LOOKUP_TIMEOUT + 5)
            with self.lock:
                hit = self.cache.get(url)
            return hit[1] if hit else {'supported': False}
        result = self.ask(url)
        with self.lock:
            if len(self.cache) > 200:
                self.cache.clear()
            # Failures are kept only briefly: they may be a passing network problem.
            self.cache[url] = (time.time() if result.get('ok') or not result.get('supported')
                               else time.time() - PAGE_CACHE_SECONDS + 30, result)
            self.busy.pop(url).set()
        return result

    def ask(self, url):
        if not self.cfg.ytdlp:
            return {'supported': False}
        cmd = self.cfg.ytdlp + ['--ignore-config', '--no-playlist', '--no-warnings', '--color', 'never',
                                '--ies', 'default,-generic',  # only sites yt-dlp really knows
                                '-J', '--', url]
        try:
            res = subprocess.run(cmd, capture_output=True, text=True, encoding='utf-8', errors='replace',
                                 timeout=PAGE_LOOKUP_TIMEOUT, env=child_env(), **NO_WINDOW, stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired:
            return {'supported': True, 'ok': False, 'error': 'yt-dlp took too long to read this page.'}
        except OSError as e:
            return {'supported': False, 'error': str(e)}
        if res.returncode != 0:
            errors = [line for line in res.stderr.splitlines() if line.startswith('ERROR:')]
            if not errors or any('Unsupported URL' in e or 'No suitable extractor' in e for e in errors):
                return {'supported': False}
            error = errors[-1]
            if re.search(r'--cookies|logged.in|sign in|log in|login required|private video|members.only', error, re.I):
                error = 'This video is only for signed-in viewers, so it can\'t be saved.'
            else:
                error = clean_error(error)
            return {'supported': True, 'ok': False, 'error': error}
        try:
            return page_summary(json.loads(res.stdout))
        except (ValueError, AttributeError, TypeError):
            return {'supported': False}


def clip_label(seconds):
    """2:05 -> '2.05', 1:02:03 -> '1.02.03' (no colons: they aren't allowed in file names)."""
    s = int(seconds)
    h, m, sec = s // 3600, s % 3600 // 60, s % 60
    return f'{h}.{m:02d}.{sec:02d}' if h else f'{m}.{sec:02d}'


def validate(raw):
    if not isinstance(raw, dict):
        raise ValueError('Each download must be an object.')
    url = str(raw.get('url') or '').strip()
    parts = urlsplit(url)
    if parts.scheme not in ('http', 'https') or not parts.hostname or len(url) > 8192 or re.search(r'[\s\x00-\x1f]', url):
        raise ValueError('Only http(s) addresses can be saved.')
    if BLOCKED_HOSTS.search(parts.hostname):
        raise ValueError("SnapBox doesn't save videos from this site.")
    referer = str(raw.get('referer') or '').strip()
    if referer and (urlsplit(referer).scheme not in ('http', 'https') or len(referer) > 4096
                    or re.search(r'[\r\n\x00]', referer)):
        referer = ''
    ua = str(raw.get('userAgent') or '').strip()
    if len(ua) > 512 or re.search(r'[\r\n\x00]', ua):
        ua = ''
    try:
        height = int(raw.get('height') or 0)
    except (TypeError, ValueError):
        height = 0
    stream = raw.get('stream') if raw.get('stream') in ('hls', 'dash', 'page') else ''
    clip = None  # a part of the video: [start, end] in seconds
    if raw.get('start') is not None or raw.get('end') is not None:
        try:
            start, end = float(raw.get('start') or 0), float(raw.get('end'))
        except (TypeError, ValueError):
            raise ValueError('The clip\'s start and end must be times.')
        if not (0 <= start < end <= 48 * 3600) or end - start < 1:
            raise ValueError('The clip must be at least 1 second long, and end after it starts.')
        clip = [round(start, 2), round(end, 2)]
    audio = raw.get('audio') if raw.get('audio') in ('mp3', 'm4a') else ''  # sound only, as this format
    title = safe_name(raw.get('title') or parts.path.rsplit('/', 1)[-1] or 'video')
    if clip:
        title = safe_name(f'{title[:120]} ({clip_label(clip[0])}-{clip_label(clip[1])})')
    return {
        'url': url,
        'referer': referer,
        'userAgent': ua,
        'title': title,
        'clip': clip,
        'audio': audio,
        'height': height if 0 < height <= 8640 else 0,
        'stream': stream,
    }


# ---------- showing a file ----------

def reveal(path):
    p = Path(path)
    if sys.platform == 'darwin':
        cmd = ['open', '-R', str(p)] if p.exists() else ['open', str(p.parent)]
    elif sys.platform.startswith('win'):
        cmd = ['explorer', f'/select,{p}']
    else:
        cmd = ['xdg-open', str(p.parent)]
    subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **NO_WINDOW)


# ---------- the local web server ----------

class Handler(BaseHTTPRequestHandler):
    server_version = f'SnapBoxHelper/{VERSION}'
    sys_version = ''
    protocol_version = 'HTTP/1.1'

    @property
    def cfg(self):
        return self.server.cfg

    def log_message(self, fmt, *args):
        if self.cfg.verbose:
            log('  http:', fmt % args)

    def allowed_origin(self, preflight=False):
        origin = self._allowed_origin(preflight)
        if origin is not None:
            self.server.touch()
        return origin

    def _allowed_origin(self, preflight=False):
        """Only the SnapBox extension, reaching this computer by its own name.
        Returns the Origin to answer with ('' when the request had none), or None."""
        if self.headers.get('Host', '') not in self.cfg.hosts:
            return None  # DNS rebinding: a website's name pointing at 127.0.0.1
        origin = self.headers.get('Origin')
        if origin is not None and origin not in self.cfg.origins:
            return None  # a web page (browsers always say where they come from)
        if preflight:
            return origin  # the browser asks before sending X-SnapBox from elsewhere
        if self.headers.get('X-SnapBox') != '1':
            return None  # only SnapBox adds it; pages can't without a preflight
        if self.command == 'POST' and not origin:
            return None  # the extension always sends its Origin with a POST
        return origin or ''

    def reply(self, code, body, origin=None):
        data = json.dumps(body).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        if origin:
            self.send_header('Access-Control-Allow-Origin', origin)
            self.send_header('Vary', 'Origin')
        self.end_headers()
        self.wfile.write(data)

    def refuse(self):
        self.reply(403, {'error': 'SnapBox Helper only answers the SnapBox extension.'})

    def do_OPTIONS(self):
        origin = self.allowed_origin(preflight=True)
        if not origin:
            self.send_response(403)
            self.send_header('Content-Length', '0')
            self.end_headers()
            return
        self.send_response(204)
        self.send_header('Access-Control-Allow-Origin', origin)
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type, X-SnapBox')
        self.send_header('Access-Control-Allow-Private-Network', 'true')
        self.send_header('Access-Control-Max-Age', '600')
        self.send_header('Vary', 'Origin')
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_GET(self):
        origin = self.allowed_origin()
        if origin is None:
            return self.refuse()
        path = urlsplit(self.path).path.rstrip('/')
        if path == '/health':
            return self.reply(200, self.server.health(), origin)
        if path == '/jobs':
            return self.reply(200, {'jobs': self.server.jobs.list()}, origin)
        self.reply(404, {'error': 'Not found'}, origin)

    def do_POST(self):
        origin = self.allowed_origin()
        if origin is None:
            return self.refuse()
        if not (self.headers.get('Content-Type') or '').lower().startswith('application/json'):
            return self.reply(415, {'error': 'Send JSON.'}, origin)
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            length = -1
        if length < 0 or length > MAX_BODY:
            return self.reply(413, {'error': 'Too much data.'}, origin)
        try:
            body = json.loads(self.rfile.read(length) or b'{}')
        except ValueError:
            return self.reply(400, {'error': 'That isn\'t valid JSON.'}, origin)

        jobs = self.server.jobs
        path = urlsplit(self.path).path.rstrip('/')
        if path == '/jobs':
            if not self.cfg.ytdlp:
                return self.reply(503, {'error': 'yt-dlp is missing. Run "Install SnapBox Helper" again.'}, origin)
            items = body.get('jobs') if isinstance(body, dict) and 'jobs' in body else [body]
            if not isinstance(items, list) or not items or len(items) > 100:
                return self.reply(400, {'error': 'Send 1 to 100 downloads.'}, origin)
            created, errors = [], []
            for raw in items:
                try:
                    created.append(jobs.add(raw))
                except ValueError as e:
                    errors.append(str(e))
            if not created:
                return self.reply(400, {'error': errors[0] if errors else 'Nothing to save.'}, origin)
            return self.reply(200, {'jobs': created, 'errors': errors}, origin)
        if path == '/pages/look':
            url = str(body.get('url') or '').strip() if isinstance(body, dict) else ''
            parts = urlsplit(url)
            if parts.scheme not in ('http', 'https') or not parts.hostname or len(url) > 4096 \
                    or re.search(r'[\s\x00-\x1f]', url):
                return self.reply(400, {'error': 'Send a page address (http or https).'}, origin)
            if BLOCKED_HOSTS.search(parts.hostname):
                return self.reply(200, {'supported': False}, origin)
            return self.reply(200, self.server.pages.look(url), origin)
        if path == '/quit':
            self.reply(200, {'ok': True}, origin)
            self.server.jobs.stop_all()
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return
        if path == '/jobs/clear':
            jobs.clear_finished()
            return self.reply(200, {'jobs': jobs.list()}, origin)
        m = re.fullmatch(r'/jobs/([0-9a-f]{12})/(cancel|reveal)', path)
        if m:
            jid, action = m.groups()
            job = jobs.get(jid)
            if not job:
                return self.reply(404, {'error': 'No such download.'}, origin)
            if action == 'cancel':
                return self.reply(200, {'job': jobs.cancel(jid)}, origin)
            if job['state'] != 'done' or not job['filepath']:
                return self.reply(409, {'error': 'That download isn\'t finished.'}, origin)
            reveal(job['filepath'])
            return self.reply(200, {'ok': True}, origin)
        self.reply(404, {'error': 'Not found'}, origin)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, cfg):
        super().__init__(('127.0.0.1', cfg.port), Handler)
        self.cfg = cfg
        self.jobs = Jobs(cfg)
        self.pages = Pages(cfg)
        self.last_used = time.time()

    def touch(self):
        self.last_used = time.time()

    def watch_idle(self, seconds):
        """Quits after `seconds` without requests or downloads (auto-started helpers)."""
        def loop():
            while True:
                time.sleep(10)
                busy = any(j['state'] in ('queued', 'downloading', 'processing') for j in self.jobs.list())
                if busy:
                    self.touch()
                elif time.time() - self.last_used > seconds:
                    log(f'Nothing to do for {seconds // 60} minutes: stopping (SnapBox starts it again when needed).')
                    self.shutdown()
                    return
        threading.Thread(target=loop, daemon=True).start()

    def health(self):
        cfg = self.cfg
        return {
            'ok': True,
            'app': 'snapbox-helper',
            'version': VERSION,
            'ytdlp': cfg.ytdlp_version,
            'ffmpeg': cfg.ffmpeg_version,
            'deno': cfg.deno_version,
            'dir': str(cfg.dir),
            'platform': sys.platform,
            'parallel': cfg.parallel,
            'clips': True,  # can save a part of a video (start and end)
            'audio': True,  # can save the sound only (MP3 or M4A)
            'installed': Path(__file__).resolve().parent == APP_DIR.resolve(),
            'autoStarted': bool(cfg.idle_exit),
            'pages': True,  # can look up pages (YouTube and other sites yt-dlp knows)
        }


# ---------- start ----------

# ---------- asking a running helper ----------

def health(port, timeout=2):
    """The running helper's /health on this port, or None."""
    req = urllib.request.Request(f'http://127.0.0.1:{port}/health', headers={'X-SnapBox': '1'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            data = json.loads(res.read(20000) or b'{}')
            return data if data.get('app') == 'snapbox-helper' else None
    except (urllib.error.URLError, OSError, ValueError):
        return None


def ask_to_quit(port):
    req = urllib.request.Request(
        f'http://127.0.0.1:{port}/quit', data=b'{}', method='POST',
        headers={'X-SnapBox': '1', 'Content-Type': 'application/json',
                 'Origin': f'chrome-extension://{DEFAULT_EXTENSION_ID}'})
    try:
        urllib.request.urlopen(req, timeout=3).close()
        return True
    except (urllib.error.URLError, OSError):
        return False


def ensure_running(port, script=None):
    """Starts the helper (this file, or `script`) in the background unless it already runs. Returns (ok, error)."""
    if health(port):
        return True, ''
    LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
    cmd = [sys.executable, str(script or Path(__file__).resolve()), '--port', str(port), '--idle-exit', str(IDLE_EXIT)]
    with open(LOG_FILE, 'a', encoding='utf-8') as out:
        opts = dict(stdin=subprocess.DEVNULL, stdout=out, stderr=out, cwd=str(Path.home()), env=child_env(),
                    close_fds=True)
        if not WINDOWS:
            subprocess.Popen(cmd, start_new_session=True, **opts)  # its own session: outlives the browser's call
        else:
            # No window, its own process group, and out of the browser's job so it outlives the call.
            flags = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
            try:
                subprocess.Popen(cmd, creationflags=flags | 0x01000000, **opts)  # CREATE_BREAKAWAY_FROM_JOB
            except OSError:
                subprocess.Popen(cmd, creationflags=flags, **opts)
    for _ in range(60):  # yt-dlp's first --version can take a few seconds
        time.sleep(0.25)
        if health(port):
            return True, ''
    tail = ''
    try:
        tail = LOG_FILE.read_text(errors='replace').strip().splitlines()[-1]
    except (OSError, IndexError):
        pass
    return False, f'SnapBox Helper didn\'t start. {tail}'.strip()


# ---------- started by the browser (native messaging) ----------
# SnapBox calls chrome.runtime.sendNativeMessage('com.snapbox.helper', ...).
# The browser runs this program with the message on stdin (4-byte length,
# then JSON) and reads the answer from stdout the same way. It only starts
# the helper's local server, which then carries on by itself.

def native_read():
    raw = sys.stdin.buffer.read(4)
    if len(raw) < 4:
        return None
    size = struct.unpack('<I', raw)[0]
    if size > 64 * 1024:
        return None
    try:
        return json.loads(sys.stdin.buffer.read(size) or b'{}')
    except ValueError:
        return None


def native_send(obj):
    data = json.dumps(obj).encode('utf-8')
    sys.stdout.buffer.write(struct.pack('<I', len(data)) + data)
    sys.stdout.buffer.flush()


def run_native():
    msg = native_read() or {}
    try:
        port = int(msg.get('port') or DEFAULT_PORT)
    except (TypeError, ValueError):
        port = DEFAULT_PORT
    if not 1024 <= port <= 65535:
        port = DEFAULT_PORT
    if msg.get('type') == 'start':
        ok, error = ensure_running(port)
        native_send({'ok': ok, 'error': error, 'port': port, 'version': VERSION})
    else:
        native_send({'ok': True, 'version': VERSION})


# ---------- installing (once) ----------

# Windows: each browser looks up its helpers in the registry (current user).
WINDOWS_BROWSERS = [
    ('Chrome', r'Software\Google\Chrome\NativeMessagingHosts'),
    ('Chromium', r'Software\Chromium\NativeMessagingHosts'),
    ('Brave', r'Software\BraveSoftware\Brave-Browser\NativeMessagingHosts'),
    ('Edge', r'Software\Microsoft\Edge\NativeMessagingHosts'),
    ('Vivaldi', r'Software\Vivaldi\NativeMessagingHosts'),
]


def register_windows(manifest_path):
    import winreg
    for name, key in WINDOWS_BROWSERS:
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, f'{key}\\{NATIVE_HOST}') as k:
            winreg.SetValueEx(k, '', 0, winreg.REG_SZ, str(manifest_path))
        print(f'✓ Registered with {name}', flush=True)


def unregister_windows():
    import winreg
    for name, key in WINDOWS_BROWSERS:
        try:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, f'{key}\\{NATIVE_HOST}')
            print(f'✓ Unregistered from {name}', flush=True)
        except OSError:
            pass


def browser_host_dirs():
    """NativeMessagingHosts folders of the Chromium browsers on this computer (Mac and Linux)."""
    if os.environ.get('SNAPBOX_HOST_DIRS'):  # for testing
        return [Path(p) for p in os.environ['SNAPBOX_HOST_DIRS'].split(os.pathsep) if p]
    if WINDOWS:
        return []
    if sys.platform == 'darwin':
        base = Path.home() / 'Library' / 'Application Support'
        browsers = ['Google/Chrome', 'Google/Chrome Beta', 'Google/Chrome Canary', 'Chromium',
                    'BraveSoftware/Brave-Browser', 'BraveSoftware/Brave-Browser-Beta', 'Microsoft Edge',
                    'Vivaldi', 'Arc/User Data']
    else:
        base = Path.home() / '.config'
        browsers = ['google-chrome', 'google-chrome-beta', 'chromium', 'BraveSoftware/Brave-Browser',
                    'microsoft-edge', 'vivaldi']
    return [base / b / 'NativeMessagingHosts' for b in browsers if (base / b).is_dir()]


# ---------- fetching the tools (only what's missing) ----------
# Official builds, each checked against its published SHA-256 before use:
#   yt-dlp   github.com/yt-dlp/yt-dlp releases (standalone, no Python needed)
#   Deno     github.com/denoland/deno releases (yt-dlp needs it for YouTube)
#   FFmpeg   Mac: ffmpeg.martin-riedl.de · Windows/Linux: github.com/yt-dlp/FFmpeg-Builds

def arch():
    m = platform.machine().lower()
    return 'arm64' if m in ('arm64', 'aarch64') else 'x64'


# Give up on a connection that stalls (under 1 KB/s for a minute) instead of waiting forever.
CURL_SAFE = ['--connect-timeout', '30', '--speed-limit', '1024', '--speed-time', '60',
             '--retry', '3', '--retry-delay', '2']


def curl_text(url):
    res = subprocess.run(['curl', '-fsSL', *CURL_SAFE, url], capture_output=True, text=True, timeout=120, **NO_WINDOW)
    if res.returncode:
        raise RuntimeError(f'Could not reach {urlsplit(url).hostname}. Check your internet connection.')
    return res.stdout


def final_url(url):
    """Where a redirecting address ends up (to find the checksum next to it)."""
    res = subprocess.run(['curl', '-fsSL', *CURL_SAFE, '-r', '0-0', '-o', os.devnull, '-w', '%{url_effective}', url],
                         capture_output=True, text=True, timeout=120, **NO_WINDOW)
    if res.returncode or not res.stdout.startswith('http'):
        raise RuntimeError(f'Could not reach {urlsplit(url).hostname}. Check your internet connection.')
    return res.stdout.strip()


def fetch_checked(url, sha256, dest, label):
    """Downloads url to dest, keeping it only if its SHA-256 is the published one."""
    BIN_DIR.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + '.part')
    print(f'  Downloading {label} from {urlsplit(url).hostname}…', flush=True)
    try:
        failed = subprocess.run(['curl', '-fL', '--progress-bar', *CURL_SAFE, '-o', str(part), url],
                                timeout=3600, **NO_WINDOW).returncode
    except subprocess.TimeoutExpired:
        failed = True
    if failed:
        part.unlink(missing_ok=True)
        raise RuntimeError(f'Downloading {label} failed. Check your internet connection and try again.')
    h = hashlib.sha256()
    with open(part, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    if h.hexdigest() != sha256.lower():
        part.unlink(missing_ok=True)
        raise RuntimeError(f'The downloaded {label} doesn\'t match its published checksum, so it was deleted.')
    os.replace(part, dest)
    return dest


def sum_for(text, name):
    for line in text.splitlines():
        bits = line.split()
        if len(bits) >= 2 and bits[-1].lstrip('*').split('/')[-1] == name:
            return bits[0]
    sums = set(re.findall(r'\b[0-9a-fA-F]{64}\b', text))
    if len(sums) == 1:  # a file for this one download (plain, or PowerShell's "Hash : …" format)
        return sums.pop().lower()
    raise RuntimeError(f'No published checksum for {name}.')


def unpack(archive, names):
    """Copies the named programs out of a .zip or .tar.xz into BIN_DIR (wherever they sit inside)."""
    import tarfile
    import zipfile
    found = set()
    if archive.suffix == '.zip':
        with zipfile.ZipFile(archive) as z:
            for info in z.infolist():
                base = info.filename.rsplit('/', 1)[-1]
                if base in names and not info.is_dir():
                    with z.open(info) as src, open(BIN_DIR / base, 'wb') as out:
                        shutil.copyfileobj(src, out)
                    found.add(base)
    else:
        with tarfile.open(archive) as t:
            for member in t.getmembers():
                base = member.name.rsplit('/', 1)[-1]
                if base in names and member.isfile():
                    with t.extractfile(member) as src, open(BIN_DIR / base, 'wb') as out:
                        shutil.copyfileobj(src, out)
                    found.add(base)
    archive.unlink(missing_ok=True)
    missing = set(names) - found
    if missing:
        raise RuntimeError(f'{", ".join(sorted(missing))} wasn\'t in the download.')
    for n in names:
        (BIN_DIR / n).chmod(0o755)


def ytdlp_asset():
    if sys.platform == 'darwin':
        return 'yt-dlp_macos'
    if WINDOWS:
        return 'yt-dlp_arm64.exe' if arch() == 'arm64' else 'yt-dlp.exe'
    if sys.platform.startswith('linux'):
        return 'yt-dlp_linux_aarch64' if arch() == 'arm64' else 'yt-dlp_linux'
    return None


def fetch_ytdlp():
    asset = ytdlp_asset()
    if not asset:
        raise RuntimeError('Fetching yt-dlp is set up for Mac, Windows and Linux only. Install yt-dlp yourself.')
    base = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/'
    fetch_checked(base + asset, sum_for(curl_text(base + 'SHA2-256SUMS'), asset), OWN_YTDLP, 'yt-dlp')
    OWN_YTDLP.chmod(0o755)
    (BIN_DIR / '.updated').write_text(str(time.time()))
    return [str(OWN_YTDLP)]


def fetch_deno():
    target = {('darwin', 'arm64'): 'aarch64-apple-darwin', ('darwin', 'x64'): 'x86_64-apple-darwin',
              ('win', 'x64'): 'x86_64-pc-windows-msvc', ('win', 'arm64'): 'x86_64-pc-windows-msvc',
              ('linux', 'x64'): 'x86_64-unknown-linux-gnu', ('linux', 'arm64'): 'aarch64-unknown-linux-gnu'}
    os_name = 'win' if WINDOWS else 'darwin' if sys.platform == 'darwin' else 'linux'
    asset = f'deno-{target[(os_name, arch())]}.zip'
    url = f'https://github.com/denoland/deno/releases/latest/download/{asset}'
    zipped = fetch_checked(url, sum_for(curl_text(url + '.sha256sum'), asset), BIN_DIR / asset, 'Deno')
    unpack(zipped, [f'deno{EXE}'])
    return str(BIN_DIR / f'deno{EXE}')


def fetch_ffmpeg():
    if sys.platform == 'darwin' and not WINDOWS:
        cpu = 'arm64' if arch() == 'arm64' else 'amd64'
        for tool in ('ffmpeg', 'ffprobe'):
            url = final_url(f'https://ffmpeg.martin-riedl.de/redirect/latest/macos/{cpu}/release/{tool}.zip')
            zipped = fetch_checked(url, sum_for(curl_text(url + '.sha256'), f'{tool}.zip'),
                                   BIN_DIR / f'{tool}.zip', tool == 'ffmpeg' and 'FFmpeg' or 'FFprobe')
            unpack(zipped, [tool])
    else:
        name = {('win', 'x64'): 'ffmpeg-master-latest-win64-gpl.zip',
                ('win', 'arm64'): 'ffmpeg-master-latest-winarm64-gpl.zip',
                ('linux', 'x64'): 'ffmpeg-master-latest-linux64-gpl.tar.xz',
                ('linux', 'arm64'): 'ffmpeg-master-latest-linuxarm64-gpl.tar.xz'}[('win' if WINDOWS else 'linux', arch())]
        base = 'https://github.com/yt-dlp/FFmpeg-Builds/releases/latest/download/'
        archive = fetch_checked(base + name, sum_for(curl_text(base + 'checksums.sha256'), name),
                                BIN_DIR / name, 'FFmpeg')
        unpack(archive, [f'ffmpeg{EXE}', f'ffprobe{EXE}'])
    return str(BIN_DIR / f'ffmpeg{EXE}')


def update_own_ytdlp(cfg):
    """Keeps the yt-dlp we fetched current (sites change often); Homebrew's is brew's job."""
    if not cfg.ytdlp or Path(cfg.ytdlp[0]) != OWN_YTDLP:
        return
    stamp = BIN_DIR / '.updated'
    try:
        if time.time() - float(stamp.read_text() or 0) < 3 * 86400:
            return
    except (OSError, ValueError):
        pass

    def run():
        try:
            subprocess.run([str(OWN_YTDLP), '-U'], capture_output=True, timeout=600, env=child_env(), **NO_WINDOW)
            stamp.write_text(str(time.time()))
            cfg.ytdlp_version = tool_version(cfg.ytdlp + ['--version']) or cfg.ytdlp_version
            log('yt-dlp is up to date:', cfg.ytdlp_version)
        except (OSError, subprocess.SubprocessError):
            pass
    threading.Thread(target=run, daemon=True).start()


def install(extension_ids):
    print(f'Installing SnapBox Helper {VERSION}\n', flush=True)
    if sys.version_info < (3, 8):
        sys.exit('Python 3.8 or newer is needed.')
    APP_DIR.mkdir(parents=True, exist_ok=True)

    # 1. The helper itself, somewhere that stays put even if the SnapBox folder moves.
    here = Path(__file__).resolve()
    target = APP_DIR / 'snapbox_helper.py'
    if here != target.resolve():
        shutil.copy2(here, target)
    target.chmod(0o755)
    print(f'✓ Helper copied to {APP_DIR}', flush=True)

    # 2. The tools: yours if you have them, else official builds (checked against their checksums).
    force = os.environ.get('SNAPBOX_FETCH_ALL')  # for testing
    problems = []
    ytdlp = None if force or os.environ.get('SNAPBOX_FETCH_YTDLP') else find_ytdlp(None)
    if ytdlp and tool_version(ytdlp + ['--version']):
        print(f'✓ yt-dlp {tool_version(ytdlp + ["--version"])} found ({ytdlp[-1]})', flush=True)
    else:
        ytdlp = fetch_ytdlp()
        print(f'✓ yt-dlp {tool_version(ytdlp + ["--version"]) or ""} installed (it keeps itself up to date)', flush=True)

    ffmpeg = None if force else shutil.which('ffmpeg', path=search_path())
    ffprobe = None if force else shutil.which('ffprobe', path=search_path())
    if not (ffmpeg and ffprobe):
        try:
            ffmpeg = fetch_ffmpeg()
        except (RuntimeError, OSError, subprocess.SubprocessError) as e:
            ffmpeg = None
            problems.append(f'FFmpeg: {e} Without it, picture and sound that come separately (YouTube above '
                            '360p, most DASH) can\'t be joined.')
    if ffmpeg:
        version = tool_version([ffmpeg, '-version'], r'version\s+(\S+)') or ''
        how = 'installed' if Path(ffmpeg).parent == BIN_DIR else 'found'
        print(f'✓ FFmpeg {version} {how}', flush=True)

    deno = None if force else shutil.which('deno', path=search_path())
    if not deno:
        try:
            deno = fetch_deno()
        except (RuntimeError, OSError, subprocess.SubprocessError) as e:
            deno = None
            problems.append(f'Deno: {e} Without it, YouTube may offer fewer qualities or fail.')
    if deno:
        version = tool_version([deno, '--version'], r'deno\s+(\S+)') or ''
        how = 'installed' if Path(deno).parent == BIN_DIR else 'found'
        print(f'✓ Deno {version} {how} (yt-dlp uses it for YouTube)', flush=True)

    # 3. The program the browser runs, and its registration with each browser.
    if WINDOWS:
        launcher = APP_DIR / 'snapbox-host.bat'
        with open(launcher, 'w', newline='') as f:  # exactly these Windows line endings
            f.write('@echo off\r\n'
                    'rem Started by your browser when SnapBox needs its helper.\r\n'
                    f'"{sys.executable}" "{target}" --native %*\r\n')
    else:
        launcher = APP_DIR / 'snapbox-host'
        launcher.write_text('#!/bin/sh\n'
                            '# Started by your browser when SnapBox needs its helper.\n'
                            f'exec "{sys.executable}" "{target}" --native "$@"\n')
        launcher.chmod(0o755)
    manifest = {
        'name': NATIVE_HOST,
        'description': 'SnapBox Helper: saves videos and streams with yt-dlp and FFmpeg',
        'path': str(launcher),
        'type': 'stdio',
        'allowed_origins': [f'chrome-extension://{i}/' for i in extension_ids],
    }
    if WINDOWS and not os.environ.get('SNAPBOX_HOST_DIRS'):
        manifest_path = APP_DIR / f'{NATIVE_HOST}.json'
        manifest_path.write_text(json.dumps(manifest, indent=2))
        register_windows(manifest_path)
    else:
        dirs = browser_host_dirs()
        if not dirs:
            sys.exit('No Chrome, Brave, Edge, Chromium, Vivaldi or Arc found. Install a browser first.')
        for d in dirs:
            d.mkdir(parents=True, exist_ok=True)
            (d / f'{NATIVE_HOST}.json').write_text(json.dumps(manifest, indent=2))
            print(f'✓ Registered with {d.parent.name if d.parent.name != "User Data" else d.parent.parent.name}',
                  flush=True)

    # 5. A first start, to be sure it works.
    old = health(DEFAULT_PORT)
    if old:  # whatever runs now (an older version, or one started by hand) makes way for the installed copy
        ask_to_quit(DEFAULT_PORT)  # started by hand from the SnapBox folder, or an older version
        time.sleep(1)
    ok, error = ensure_running(DEFAULT_PORT, target)  # the installed copy, as the browser will start it
    if not ok:
        sys.exit(f'\n✗ {error}\nLog: {LOG_FILE}')
    h = health(DEFAULT_PORT) or {}
    print(f'\n✓ SnapBox Helper works. It saves to {h.get("dir", DEFAULT_SAVE_DIR)}.', flush=True)
    for p in problems:
        print(f'\n! {p}', flush=True)
    print('\nDone. Reload SnapBox in your browser (or restart the browser). From now on SnapBox starts\n'
          'the helper by itself when you download, and it quits when it has nothing to do.\n'
          'You can close this window.', flush=True)


def uninstall():
    print('Removing SnapBox Helper\n', flush=True)
    if health(DEFAULT_PORT):
        ask_to_quit(DEFAULT_PORT)
        print('✓ Stopped it', flush=True)
    if WINDOWS and not os.environ.get('SNAPBOX_HOST_DIRS'):
        unregister_windows()
        time.sleep(1)  # let the stopped helper let go of its files
    for d in browser_host_dirs():
        f = d / f'{NATIVE_HOST}.json'
        if f.exists():
            f.unlink()
            print(f'✓ Unregistered from {f.parent.parent.name}', flush=True)
    if APP_DIR.exists():
        shutil.rmtree(APP_DIR, ignore_errors=True)
        print(f'✓ Removed {APP_DIR} (with the yt-dlp, FFmpeg and Deno it downloaded, if any)', flush=True)
    print('\nDone. Your saved videos are untouched. You can close this window.', flush=True)



def already_running(port):
    try:
        with urllib.request.urlopen(f'http://127.0.0.1:{port}/health', timeout=2) as res:
            return b'snapbox' in res.read(2000).lower()
    except urllib.error.HTTPError as e:
        return b'snapbox' in (e.read(2000) or b'').lower()
    except (urllib.error.URLError, OSError):
        return False


def main():
    # Started by the browser: native messaging passes the caller's origin as an
    # argument (and more on Windows), so this comes before the option parser.
    if '--native' in sys.argv[1:]:
        return run_native()

    ap = argparse.ArgumentParser(description='SnapBox Helper: saves videos and streams for the SnapBox extension '
                                             'with yt-dlp and FFmpeg.')
    ap.add_argument('--port', type=int, default=DEFAULT_PORT, help=f'port on 127.0.0.1 (default {DEFAULT_PORT})')
    ap.add_argument('--dir', default=os.environ.get('SNAPBOX_DIR') or str(DEFAULT_SAVE_DIR),
                    help=f'folder for saved files (default {DEFAULT_SAVE_DIR})')
    ap.add_argument('--extension-id', action='append', default=[],
                    help='ID of a SnapBox copy allowed to use the helper (repeatable; default: the official ID)')
    ap.add_argument('--parallel', type=int, default=2, help='downloads at the same time (default 2)')
    ap.add_argument('--yt-dlp', dest='ytdlp', help='path to yt-dlp (default: found on PATH)')
    ap.add_argument('--ffmpeg', help='path to ffmpeg (default: found on PATH)')
    ap.add_argument('--verbose', action='store_true', help='print yt-dlp\'s output and every request')
    ap.add_argument('--idle-exit', type=int, default=0, metavar='SECONDS',
                    help='quit after this long with nothing to do (used when SnapBox starts it)')
    ap.add_argument('--install', action='store_true',
                    help='install it so SnapBox can start it by itself (fetches yt-dlp if needed)')
    ap.add_argument('--uninstall', action='store_true', help='remove what --install set up')
    cfg = ap.parse_args()

    if not 1024 <= cfg.port <= 65535:
        ap.error('--port must be between 1024 and 65535')
    ids = cfg.extension_id or [DEFAULT_EXTENSION_ID]
    for i in ids:
        if not re.fullmatch(r'[a-p]{32}', i):
            ap.error(f'{i!r} isn\'t an extension ID (32 letters a–p, shown in chrome://extensions)')
    if cfg.install:
        return install(ids)
    if cfg.uninstall:
        return uninstall()
    cfg.origins = {f'chrome-extension://{i}' for i in ids}
    cfg.hosts = {f'127.0.0.1:{cfg.port}', f'localhost:{cfg.port}', f'[::1]:{cfg.port}'}
    cfg.parallel = max(1, min(cfg.parallel, 6))

    cfg.dir = Path(os.path.expanduser(cfg.dir)).resolve()
    problem = folder_problem(cfg.dir)
    if problem is not None:
        folder = usable_save_dir(cfg.dir)
        if folder is None:
            sys.exit(f'Can\'t write to {cfg.dir}: {problem}\nChoose another folder with --dir.')
        print(f'! Can\'t save in {cfg.dir} ({problem}): saving to {folder} instead.', flush=True)
        cfg.dir = folder
    shutil.rmtree(cfg.dir / '.snapbox-partial', ignore_errors=True)  # left by a crash

    cfg.ytdlp = find_ytdlp(cfg.ytdlp)
    cfg.ytdlp_version = tool_version(cfg.ytdlp + ['--version']) if cfg.ytdlp else None
    if cfg.ytdlp and not cfg.ytdlp_version:
        cfg.ytdlp = None
    cfg.ffmpeg = cfg.ffmpeg or shutil.which('ffmpeg', path=search_path())
    cfg.ffprobe = (shutil.which('ffprobe', path=str(Path(cfg.ffmpeg).parent)) if cfg.ffmpeg else None) \
        or shutil.which('ffprobe', path=search_path())
    cfg.ffmpeg_version = tool_version([cfg.ffmpeg, '-version'], r'version\s+(\S+)') if cfg.ffmpeg else None
    if not cfg.ffmpeg_version:
        cfg.ffmpeg = cfg.ffprobe = None
    deno = shutil.which('deno', path=search_path())  # yt-dlp finds it on PATH (child_env)
    cfg.deno_version = tool_version([deno, '--version'], r'deno\s+(\S+)') if deno else None

    update_own_ytdlp(cfg)
    try:
        server = Server(cfg)
    except OSError as e:
        if already_running(cfg.port):
            sys.exit(f'SnapBox Helper is already running on port {cfg.port}.')
        sys.exit(f'Can\'t listen on 127.0.0.1:{cfg.port}: {e}. Try another --port (and set it in SnapBox settings).')

    print(f'SnapBox Helper {VERSION} on http://127.0.0.1:{cfg.port}', flush=True)
    print(f'  saves to   {cfg.dir}', flush=True)
    print(f'  yt-dlp     {cfg.ytdlp_version or "NOT FOUND: run the installer (--install) or brew install yt-dlp"}', flush=True)
    print(f'  FFmpeg     {cfg.ffmpeg_version or "not found: run the installer again (--install)"}', flush=True)
    print(f'  Deno       {cfg.deno_version or "not found: YouTube may not work (run the installer again)"}', flush=True)
    print(f'  answers    {", ".join(sorted(ids))}', flush=True)
    if cfg.idle_exit:
        print(f'Started by SnapBox: quits after {max(60, cfg.idle_exit) // 60} minutes with nothing to do.', flush=True)
    else:
        print('Leave this window open while you download. Ctrl+C stops it.', flush=True)

    def stop(*_):
        server.jobs.stop_all()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    if cfg.idle_exit:
        server.watch_idle(max(60, cfg.idle_exit))
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        server.jobs.stop_all()
    finally:
        server.server_close()
        time.sleep(0.3)
        print('\nSnapBox Helper stopped.', flush=True)


if __name__ == '__main__':
    main()
