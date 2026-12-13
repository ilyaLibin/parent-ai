"""Fetcher: downloads reel metadata/video with yt-dlp for the api.

Isolated on purpose — it holds the burner Instagram/Facebook cookies and parses
untrusted media, and nothing else. No .env, no published port; the api reaches it on
the compose network with a bearer token.
"""
import hmac
import json
import logging
import os
import re
import shutil
import sys
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout

from flask import Flask, jsonify, request, send_file

from ig_login import LoginBusy, LoginManager, LoginRefused, PlaywrightDriver
from fetch_core import (
    SITES, FetchError, fetch_for_analysis, fetch_media, fetch_metadata, resolve_short_link,
    session_status, site_for_url, validate_cookies,
)

logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
log = logging.getLogger('fetcher')

TOKEN = os.environ.get('FETCHER_TOKEN', '')
STATE_DIR = os.environ.get('FETCHER_STATE_DIR', '/state')
TMP_DIR = os.environ.get('FETCH_TMP_DIR', '/fetch_tmp')
JOB_TIMEOUT_SEC = 300  # download + frames + iPhone normalization
JOB_MAX_AGE_SEC = 3600
JOB_ID_RE = re.compile(r'^[0-9a-f]{32}$')
MAX_COOKIES_BYTES = 100 * 1024

if not TOKEN:
    sys.exit('FETCHER_TOKEN is required')

os.makedirs(STATE_DIR, exist_ok=True)
os.makedirs(TMP_DIR, exist_ok=True)

app = Flask(__name__)
app.config['MAX_CONTENT_LENGTH'] = MAX_COOKIES_BYTES + 4096
executor = ThreadPoolExecutor(max_workers=2)


def cookie_path(site):
    return os.path.join(STATE_DIR, f'{site}.txt')


def status_path():
    return os.path.join(STATE_DIR, 'status.json')


def read_status():
    try:
        with open(status_path()) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def record_result(site, ok, error=None):
    status = read_status()
    status[site] = {'at': int(time.time()), 'ok': ok, **({'error': error} if error else {})}
    tmp = status_path() + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(status, f)
    os.replace(tmp, status_path())


def purge_old_jobs():
    now = time.time()
    for name in os.listdir(TMP_DIR):
        path = os.path.join(TMP_DIR, name)
        if JOB_ID_RE.match(name) and os.path.isdir(path) and now - os.path.getmtime(path) > JOB_MAX_AGE_SEC:
            shutil.rmtree(path, ignore_errors=True)


@app.before_request
def check_token():
    if request.path == '/health':
        return None
    auth = request.headers.get('Authorization', '')
    if not hmac.compare_digest(auth.encode(), f'Bearer {TOKEN}'.encode()):
        return jsonify({'error': 'unauthorized'}), 401
    return None


def err(code, status=422, site=None):
    body = {'error': code}
    if site:
        body['site'] = site
    return jsonify(body), status


def run_job(fn, url, site, job_dir, **kwargs):
    """Run a yt-dlp job with a hard timeout and record the outcome for the Settings page."""
    future = executor.submit(fn, url, site, cookie_path(site), job_dir, **kwargs)
    try:
        result = future.result(timeout=JOB_TIMEOUT_SEC)
    except FutureTimeout:
        record_result(site, False, 'timeout')
        raise FetchError('unavailable', site, 'timeout')
    except FetchError as e:
        record_result(site, False, e.code)
        log.warning('fetch failed (%s): %s', site, e.code)
        raise
    except Exception as e:  # unexpected — keep the message out of logs only as a type
        record_result(site, False, 'unavailable')
        log.exception('fetch crashed (%s): %s', site, type(e).__name__)
        raise FetchError('unavailable', site) from e
    record_result(site, True)
    return result


def body_url():
    data = request.get_json(silent=True) or {}
    url = data.get('url')
    return (url if isinstance(url, str) else ''), data


@app.get('/health')
def health():
    return jsonify({'ok': True})


@app.post('/metadata')
def metadata():
    purge_old_jobs()
    url, _ = body_url()
    site = site_for_url(url)
    if not site:
        return err('unsupported_url', 400)
    url = resolve_short_link(url)
    job_id = uuid.uuid4().hex
    job_dir = os.path.join(TMP_DIR, job_id)
    os.makedirs(job_dir)
    try:
        meta = run_job(fetch_metadata, url, site, job_dir)
    except FetchError as e:
        shutil.rmtree(job_dir, ignore_errors=True)
        return err(e.code, 422, e.site)
    if meta.get('cover'):
        meta['cover'] = f'{job_id}/{meta["cover"]}'
    return jsonify({'jobId': job_id, **meta})


@app.post('/media')
def media():
    url, data = body_url()
    job_id = data.get('jobId')
    site = site_for_url(url)
    if not site:
        return err('unsupported_url', 400)
    if not isinstance(job_id, str) or not JOB_ID_RE.match(job_id):
        return err('bad_request', 400)
    job_dir = os.path.join(TMP_DIR, job_id)
    if not os.path.isdir(job_dir):
        return err('bad_request', 400)
    url = resolve_short_link(url)
    try:
        result = run_job(fetch_media, url, site, job_dir)
    except FetchError as e:
        return err(e.code, 422, e.site)
    return jsonify({
        'video': f'{job_id}/{result["video"]}' if result['video'] else None,
        'frames': [f'{job_id}/{f}' for f in result['frames']],
    })


@app.post('/analysis-media')
def analysis_media():
    """For collections: frames every few seconds (t-<ms>.jpg) and the audio track (audio.mp3)."""
    url, data = body_url()
    job_id = data.get('jobId')
    site = site_for_url(url)
    if not site:
        return err('unsupported_url', 400)
    if not isinstance(job_id, str) or not JOB_ID_RE.match(job_id):
        return err('bad_request', 400)
    job_dir = os.path.join(TMP_DIR, job_id)
    if not os.path.isdir(job_dir):
        return err('bad_request', 400)
    url = resolve_short_link(url)
    try:
        result = run_job(fetch_for_analysis, url, site, job_dir)
    except FetchError as e:
        return err(e.code, 422, e.site)
    return jsonify({
        'frames': [{'file': f'{job_id}/{f["file"]}', 'tSec': f['tSec']} for f in result['frames']],
        'audio': f'{job_id}/{result["audio"]}' if result['audio'] else None,
    })


@app.delete('/jobs/<job_id>')
def delete_job(job_id):
    if not JOB_ID_RE.match(job_id):
        return err('bad_request', 400)
    shutil.rmtree(os.path.join(TMP_DIR, job_id), ignore_errors=True)
    return jsonify({'ok': True})


def read_cookies(site):
    try:
        with open(cookie_path(site)) as f:
            return f.read()
    except OSError:
        return None


def write_cookies(site, text):
    path = cookie_path(site)
    tmp = path + '.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        f.write(text if text.lstrip().startswith('# ') else '# Netscape HTTP Cookie File\n' + text)
    os.replace(tmp, path)
    status = read_status()
    status.pop(site, None)  # a new login starts with a clean "last result"
    with open(status_path(), 'w') as f:
        json.dump(status, f)
    log.info('cookies updated for %s', site)


ig_login = LoginManager(STATE_DIR, PlaywrightDriver, on_cookies=lambda text: write_cookies('instagram', text))


def site_status(site):
    try:
        saved_at = round(os.path.getmtime(cookie_path(site)), 3)  # ms: compared with import start times
    except OSError:
        saved_at = None
    status = session_status(site, read_cookies(site), read_status().get(site), saved_at)
    if site == 'instagram':
        status.update(ig_login.status())
    return status


@app.get('/sessions')
def sessions():
    return jsonify({site: site_status(site) for site in SITES})


@app.put('/sessions/<site>')
def put_session(site):
    if site not in SITES:
        return err('bad_request', 400)
    data = request.get_json(silent=True) or {}
    text = data.get('cookies')
    if not isinstance(text, str) or not text.strip():
        return jsonify({'error': 'Paste the cookies.txt contents.'}), 400
    if len(text.encode()) > MAX_COOKIES_BYTES:
        return jsonify({'error': 'File is too large for a cookies.txt.'}), 400
    ok, error = validate_cookies(site, text)
    if not ok:
        return jsonify({'error': error}), 400
    write_cookies(site, text)
    return jsonify(site_status(site))


@app.delete('/sessions/<site>')
def delete_session(site):
    if site not in SITES:
        return err('bad_request', 400)
    try:
        os.remove(cookie_path(site))
    except FileNotFoundError:
        pass
    if site == 'instagram':
        ig_login.forget()
    return jsonify(site_status(site))


# --- Instagram login (username + password, code from the user) -------------------

@app.put('/sessions/instagram/credentials')
def ig_credentials():
    data = request.get_json(silent=True) or {}
    try:
        ig_login.save_credentials(data.get('username'), data.get('password'))
    except ValueError as e:
        return jsonify({'error': str(e)}), 400
    except LoginBusy:
        return err('login_in_progress', 409)
    return jsonify(site_status('instagram'))


@app.post('/sessions/instagram/login')
def ig_start():
    data = request.get_json(silent=True) or {}
    try:
        ig_login.start(auto=data.get('auto') is True)
    except LoginBusy:
        return err('login_in_progress', 409)
    except LoginRefused as e:
        return jsonify({'error': 'refused', 'reason': e.reason}), 409
    return jsonify(site_status('instagram'))


@app.post('/sessions/instagram/login/code')
def ig_code():
    data = request.get_json(silent=True) or {}
    try:
        ig_login.submit_code(data.get('code'))
    except ValueError as e:
        return jsonify({'error': str(e)}), 400
    return jsonify(site_status('instagram'))


@app.get('/sessions/instagram/login/screenshot')
def ig_screenshot():
    path = ig_login.screenshot_path
    if not path:
        return err('not_found', 404)
    return send_file(path, mimetype='image/png', max_age=0)


if __name__ == '__main__':
    app.run(host='127.0.0.1', port=int(os.environ.get('FETCHER_PORT', '5070')))
