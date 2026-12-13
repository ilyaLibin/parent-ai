"""Pure helpers plus the yt-dlp / ffmpeg wrappers for the fetcher service.

This is the only code that touches the burner-account cookies or downloads untrusted
media, so it runs in its own container (see packages/fetcher/Dockerfile).
"""
import http.cookiejar
import os
import shutil
import subprocess
import tempfile
import urllib.request
import warnings
from urllib.parse import urlparse

SITE_HOSTS = {
    'instagram': {'instagram.com', 'www.instagram.com'},
    'facebook': {'facebook.com', 'www.facebook.com', 'm.facebook.com', 'fb.watch'},
}
SITE_DOMAIN = {'instagram': 'instagram.com', 'facebook': 'facebook.com'}
# The cookie that marks a live session, and the one that holds the account id.
KEY_COOKIE = {'instagram': 'sessionid', 'facebook': 'xs'}
ACCOUNT_COOKIE = {'instagram': 'ds_user_id', 'facebook': 'c_user'}
SITES = tuple(SITE_HOSTS)


def site_for_url(url: str):
    try:
        parsed = urlparse(url)
    except ValueError:
        return None
    if parsed.scheme not in ('http', 'https'):
        return None
    host = (parsed.hostname or '').lower()
    for site, hosts in SITE_HOSTS.items():
        if host in hosts:
            return site
    return None


def _load_jar(text: str):
    """Parse Netscape cookies text. Returns a list of cookies or None if it isn't one."""
    if not text or not text.strip():
        return None
    with tempfile.NamedTemporaryFile('w', suffix='.txt', delete=False) as f:
        # MozillaCookieJar insists on the magic header line.
        if not text.lstrip().startswith('# Netscape HTTP Cookie File') and not text.lstrip().startswith('# HTTP Cookie File'):
            f.write('# Netscape HTTP Cookie File\n')
        f.write(text)
        path = f.name
    try:
        jar = http.cookiejar.MozillaCookieJar(path)
        with warnings.catch_warnings():
            warnings.simplefilter('ignore')  # cookiejar warns loudly on malformed lines
            jar.load(ignore_discard=True, ignore_expires=True)
        cookies = list(jar)
    except (http.cookiejar.LoadError, OSError, ValueError):
        return None
    finally:
        os.unlink(path)
    return cookies or None


def _domain_site(domain: str):
    d = domain.lstrip('.').lower()
    for site, base in SITE_DOMAIN.items():
        if d == base or d.endswith('.' + base):
            return site
    return None


def validate_cookies(site: str, text: str):
    cookies = _load_jar(text)
    if cookies is None:
        return False, 'Not a cookies.txt file (Netscape format) — export it with a cookies.txt extension.'
    for c in cookies:
        other = _domain_site(c.domain)
        if other != site:
            return False, f'File contains cookies for {c.domain.lstrip(".") or "another site"} ({other or "unknown"}) — export only {SITE_DOMAIN[site]} cookies.'
    names = {c.name for c in cookies}
    needed = [KEY_COOKIE[site], ACCOUNT_COOKIE[site]]
    missing = [n for n in needed if n not in names]
    if missing:
        return False, f'Missing {", ".join(missing)} cookie — are you logged in to {SITE_DOMAIN[site]} in that browser?'
    return True, None


def session_status(site: str, text, last_result, saved_at=None):
    cookies = _load_jar(text) if text else None
    by_name = {c.name: c for c in cookies or []}
    key = by_name.get(KEY_COOKIE[site])
    account = by_name.get(ACCOUNT_COOKIE[site])
    return {
        'connected': key is not None,
        'accountId': account.value if account is not None and key is not None else None,
        'expiresAt': key.expires if key is not None and key.expires else None,
        'lastResult': last_result,
        # When the cookies file was last written (paste or automatic login), in seconds.
        'savedAt': saved_at if text else None,
    }


def classify_error(message: str) -> str:
    m = message.lower()
    if 'unsupported url' in m:
        return 'unsupported_url'
    if 'checkpoint' in m or 'challenge' in m:
        return 'checkpoint'
    if 'login required' in m or 'log in' in m or 'cookies' in m or 'not logged in' in m:
        return 'login_required'
    if 'rate-limit' in m or 'rate limit' in m or 'too many requests' in m or 'http error 429' in m:
        return 'rate_limited'
    return 'unavailable'


# --- yt-dlp / ffmpeg ---------------------------------------------------------

MAX_DURATION_SEC = 600
MAX_FILESIZE = 200 * 1024 * 1024
FORMAT = 'best[height<=720][ext=mp4]/best[height<=720]/best'


class FetchError(Exception):
    def __init__(self, code: str, site=None, detail: str = ''):
        super().__init__(detail or code)
        self.code = code
        self.site = site


def _ydl_opts(cookie_file, job_dir=None):
    opts = {
        'quiet': True,
        'no_warnings': True,
        'noplaylist': True,
        'allowed_extractors': ['instagram.*', 'facebook.*'],
        'max_filesize': MAX_FILESIZE,
        'format': FORMAT,
        'socket_timeout': 30,
    }
    if cookie_file and os.path.exists(cookie_file):
        opts['cookiefile'] = cookie_file
    if job_dir:
        opts['outtmpl'] = os.path.join(job_dir, 'video.%(ext)s')
    return opts


def _run_ydl(url, site, opts, download):
    import yt_dlp
    # yt-dlp saves its cookie jar back to `cookiefile` on close. Point it at a private
    # copy (in the fetcher's own /tmp, not the fetch_tmp volume the api can read) so a
    # job can't overwrite cookies the user just uploaded, and parallel jobs don't race.
    private_dir = None
    if opts.get('cookiefile'):
        private_dir = tempfile.mkdtemp(prefix='ck-')
        copy = os.path.join(private_dir, 'cookies.txt')
        shutil.copyfile(opts['cookiefile'], copy)
        os.chmod(copy, 0o600)
        opts = {**opts, 'cookiefile': copy}
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=download)
    except yt_dlp.utils.DownloadError as e:
        raise FetchError(classify_error(str(e)), site, str(e)) from e
    finally:
        if private_dir:
            shutil.rmtree(private_dir, ignore_errors=True)
    if info is None:
        raise FetchError('unavailable', site)
    # A post with several videos comes back as a playlist; take the first entry.
    if info.get('_type') == 'playlist':
        entries = [e for e in info.get('entries') or [] if e]
        if not entries:
            raise FetchError('unavailable', site)
        info = entries[0]
    return info


def _download_https(url, dest):
    if not url or urlparse(url).scheme != 'https':
        return False
    req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
    with urllib.request.urlopen(req, timeout=30) as r, open(dest, 'wb') as f:
        shutil.copyfileobj(r, f, length=1 << 16)
    return True


def resolve_short_link(url):
    """fb.watch and facebook.com/share/... are redirects that yt-dlp's Facebook extractor
    doesn't match (and the generic extractor is disabled), so follow them first. The
    target must still be on the allowlist; otherwise keep the original URL."""
    parsed = urlparse(url)
    host = (parsed.hostname or '').lower()
    if host != 'fb.watch' and not parsed.path.startswith('/share/'):
        return url
    try:
        req = urllib.request.Request(url, method='HEAD', headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(req, timeout=15) as r:
            final = r.geturl()
    except Exception:
        return url
    if site_for_url(final) and '/login' not in urlparse(final).path:
        return final
    return url


def fetch_metadata(url, site, cookie_file, job_dir):
    info = _run_ydl(url, site, _ydl_opts(cookie_file), download=False)
    duration = info.get('duration')
    if duration and duration > MAX_DURATION_SEC:
        raise FetchError('too_long', site)
    cover = None
    try:
        if _download_https(info.get('thumbnail'), os.path.join(job_dir, 'cover.jpg')):
            cover = 'cover.jpg'
    except Exception:  # a missing cover is not fatal
        cover = None
    return {
        'source': site,
        'sourceId': info.get('id'),
        'webpageUrl': info.get('webpage_url') or url,
        'uploader': info.get('uploader') or info.get('channel') or info.get('uploader_id'),
        'description': info.get('description') or info.get('title'),
        'durationSec': int(duration) if duration else None,
        'cover': cover,
    }


def fetch_media(url, site, cookie_file, job_dir):
    info = _run_ydl(url, site, _ydl_opts(cookie_file, job_dir), download=True)
    files = [f for f in os.listdir(job_dir) if f.startswith('video.')]
    if not files:
        raise FetchError('unavailable', site, 'no video file downloaded')
    video = os.path.join(job_dir, 'video.mp4')
    if files[0] != 'video.mp4':
        os.replace(os.path.join(job_dir, files[0]), video)
    frames = extract_frames(job_dir, video, info.get('duration'))
    try:
        normalize_video(video)
    except FetchError:
        # Can't make it iPhone-playable: keep the frames, drop the video.
        os.remove(video)
        return {'video': None, 'frames': frames}
    return {'video': 'video.mp4', 'frames': frames}


def probe_duration(video):
    r = subprocess.run(
        ['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', video],
        capture_output=True, text=True, timeout=30,
    )
    try:
        return float(r.stdout.strip())
    except ValueError:
        return None


def extract_frames(job_dir, video, duration):
    """Grab frames at 25/50/75%. yt-dlp often has no duration for anonymous Instagram
    requests, so fall back to probing the downloaded file."""
    duration = duration or probe_duration(video)
    frames = []
    if not duration:
        return frames
    for i, frac in enumerate((0.25, 0.5, 0.75), start=1):
        out = os.path.join(job_dir, f'frame{i}.jpg')
        r = subprocess.run(
            ['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-ss', f'{duration * frac:.2f}',
             '-i', video, '-frames:v', '1', '-q:v', '3', out],
            capture_output=True, timeout=60,
        )
        if r.returncode == 0 and os.path.exists(out):
            frames.append(f'frame{i}.jpg')
    return frames


NORMALIZE_TIMEOUT_SEC = 150


def _codec(video, stream):
    r = subprocess.run(
        ['ffprobe', '-v', 'error', '-select_streams', stream, '-show_entries', 'stream=codec_name,pix_fmt',
         '-of', 'csv=p=0', video],
        capture_output=True, text=True, timeout=30,
    )
    return r.stdout.strip().split(',') if r.stdout.strip() else []


def normalize_video(video):
    """Make the stored video play on iPhone and start fast: H.264 (yuv420p) + AAC with
    the moov index first (+faststart). Already-compatible files are only remuxed."""
    v = _codec(video, 'v:0')
    a = _codec(video, 'a:0')
    compatible = v[:1] == ['h264'] and (len(v) < 2 or v[1] == 'yuv420p') and (not a or a[:1] == ['aac'])
    out = video + '.norm.mp4'
    if compatible:
        args = ['-c', 'copy']
    else:
        args = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-vf', "scale='trunc(min(720,iw)/2)*2':-2",
                '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k']
    try:
        r = subprocess.run(
            ['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-i', video, *args, '-movflags', '+faststart', out],
            capture_output=True, timeout=NORMALIZE_TIMEOUT_SEC,
        )
    except subprocess.TimeoutExpired as e:
        raise FetchError('unavailable', None, 'normalize timeout') from e
    if r.returncode != 0 or not os.path.exists(out):
        if os.path.exists(out):
            os.remove(out)
        raise FetchError('unavailable', None, 'normalize failed')
    os.replace(out, video)


# --- collection analysis: dense frames + audio ---------------------

ANALYSIS_MAX_FRAMES = 24
ANALYSIS_MIN_INTERVAL_SEC = 1.5
ANALYSIS_FRAME_WIDTH = 640


def frame_times(duration):
    """Evenly spaced times (sec) for the analysis frames, mid-interval so the first frame
    isn't the black/title opening: at most ANALYSIS_MAX_FRAMES, at least 1.5 s apart."""
    if not duration or duration <= 0:
        return []
    interval = max(ANALYSIS_MIN_INTERVAL_SEC, duration / ANALYSIS_MAX_FRAMES)
    times = []
    t = interval / 2
    while t < duration and len(times) < ANALYSIS_MAX_FRAMES:
        times.append(round(t, 1))
        t += interval
    return times


def frame_name(t):
    return f't-{int(round(t * 1000))}.jpg'


def extract_dense_frames(job_dir, video, duration):
    duration = duration or probe_duration(video)
    frames = []
    for t in frame_times(duration):
        name = frame_name(t)
        out = os.path.join(job_dir, name)
        r = subprocess.run(
            ['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-ss', f'{t:.2f}', '-i', video, '-frames:v', '1',
             '-vf', f"scale='min({ANALYSIS_FRAME_WIDTH},iw)':-2", '-q:v', '4', out],
            capture_output=True, timeout=60,
        )
        if r.returncode == 0 and os.path.exists(out):
            frames.append({'file': name, 'tSec': t})
    return frames


AUDIO_BITRATE = '32k'  # speech only; keeps a 10-minute reel near 2.5 MB


def extract_audio(job_dir, video):
    """Mono low-bitrate MP3 of the reel's sound for transcription, or None (no audio track)."""
    out = os.path.join(job_dir, 'audio.mp3')
    r = subprocess.run(
        ['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-i', video, '-vn', '-ac', '1', '-ar', '16000',
         '-c:a', 'libmp3lame', '-b:a', AUDIO_BITRATE, out],
        capture_output=True, timeout=120,
    )
    if r.returncode != 0 or not os.path.exists(out) or os.path.getsize(out) < 1000:
        if os.path.exists(out):
            os.remove(out)
        return None
    return 'audio.mp3'


def fetch_for_analysis(url, site, cookie_file, job_dir):
    """Download the reel, take frames every few seconds and pull out its audio (the api has
    it transcribed). The video is not normalized — it isn't kept."""
    info = _run_ydl(url, site, _ydl_opts(cookie_file, job_dir), download=True)
    files = [f for f in os.listdir(job_dir) if f.startswith('video.')]
    if not files:
        raise FetchError('unavailable', site, 'no video file downloaded')
    video = os.path.join(job_dir, files[0])
    frames = extract_dense_frames(job_dir, video, info.get('duration'))
    return {'frames': frames, 'audio': extract_audio(job_dir, video)}
