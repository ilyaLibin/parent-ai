"""Instagram re-login for the burner account.

The fetcher keeps the account's username and password (state dir, mode 600) and logs
in on Instagram's real web login page with headless Chromium. When Instagram asks for
an SMS / 2FA code, the login waits (in memory, up to code_timeout) for the user to send
it through the bot or Settings. On success the browser's instagram.com cookies become
/state/instagram.txt, the same file yt-dlp already reads.

The password never leaves this module: status() reports only the username.
"""

import json
import logging
import os
import queue
import re
import threading
import time
from urllib.parse import urlparse

log = logging.getLogger('fetcher.ig_login')

CODE_RE = re.compile(r'^\d{6,8}$')
USERNAME_RE = re.compile(r'^[A-Za-z0-9._]{1,30}$')
MAX_CODE_TRIES = 3
# Outcomes that need a person to look before trying again automatically.
BLOCKING = {'bad_password', 'checkpoint', 'unknown'}


class LoginBusy(Exception):
    pass


class LoginRefused(Exception):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


# --- pure helpers --------------------------------------------------------------

def normalize_username(raw):
    if not isinstance(raw, str):
        return None
    name = raw.strip().lstrip('@')
    return name if USERNAME_RE.match(name) else None


def cookies_to_netscape(cookies):
    lines = ['# Netscape HTTP Cookie File']
    for c in cookies:
        domain = c.get('domain', '')
        if not domain.lstrip('.').endswith('instagram.com'):
            continue
        expires = int(c.get('expires') or 0)
        lines.append('\t'.join([
            domain,
            'TRUE' if domain.startswith('.') else 'FALSE',
            c.get('path') or '/',
            'TRUE' if c.get('secure') else 'FALSE',
            str(max(expires, 0)),
            c.get('name', ''),
            c.get('value', ''),
        ]))
    return '\n'.join(lines) + '\n'


_CODE_WORDS = ('enter the code', 'security code', 'confirmation code', '6-digit', '8-digit',
               'we sent', 'login code', 'enter code')
_BAD_PASSWORD = ('password was incorrect', 'incorrect password', 'password you entered is incorrect')
_CHECKPOINT_PATHS = ('/accounts/suspended', '/accounts/disabled')


def classify_page(url, text):
    """What Instagram is showing: logged_in | code | bad_password | checkpoint | unknown."""
    path = urlparse(url).path
    t = (text or '').lower()
    if '/two_factor' in path:
        return 'code'
    if path.startswith('/challenge') or path.startswith('/auth_platform'):
        if any(w in t for w in _CODE_WORDS):
            return 'code'
        # Instagram's splash (logo + "from Meta") shows while this page loads.
        return 'checkpoint' if len(re.sub(r'\s+', ' ', t).strip()) >= 25 else 'unknown'
    if any(p in path for p in _CHECKPOINT_PATHS):
        return 'checkpoint'
    if any(w in t for w in _BAD_PASSWORD):
        return 'bad_password'
    if path.startswith('/accounts/login'):
        return 'unknown'
    return 'logged_in'


# --- login manager -------------------------------------------------------------

class LoginManager:
    def __init__(self, state_dir, driver_factory, on_cookies, clock=time.time,
                 code_timeout=600, auto_interval=1800):
        self._dir = state_dir
        self._driver_factory = driver_factory
        self._on_cookies = on_cookies
        self._clock = clock
        self._code_timeout = code_timeout
        self._auto_interval = auto_interval
        self._lock = threading.Lock()
        self._codes = queue.Queue()
        self._login = {'state': 'idle', 'at': None}

    # files

    @property
    def _creds_path(self):
        return os.path.join(self._dir, 'instagram-login.json')

    @property
    def _shot_path(self):
        return os.path.join(self._dir, 'instagram-login.png')

    @property
    def screenshot_path(self):
        return self._shot_path if os.path.exists(self._shot_path) else None

    def _load(self):
        try:
            with open(self._creds_path) as f:
                data = json.load(f)
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _save(self, data):
        tmp = self._creds_path + '.tmp'
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w') as f:
            json.dump(data, f)
        os.replace(tmp, self._creds_path)

    def _update(self, **fields):
        data = self._load()
        data.update(fields)
        self._save(data)

    # public api

    def status(self):
        data = self._load()
        with self._lock:
            login = dict(self._login)
        login['hasScreenshot'] = self.screenshot_path is not None
        return {'username': data.get('username'), 'hasPassword': bool(data.get('password')), 'login': login}

    def save_credentials(self, username, password):
        name = normalize_username(username)
        if not name:
            raise ValueError('Enter the Instagram username (letters, numbers, . and _).')
        if not isinstance(password, str) or not password:
            raise ValueError('Enter the password.')
        with self._lock:
            if self._login['state'] in ('running', 'needs_code'):
                raise LoginBusy()
        self._update(username=name, password=password, blocked=False)
        return self.start(auto=False)

    def start(self, auto):
        with self._lock:
            if self._login['state'] in ('running', 'needs_code'):
                raise LoginBusy()
            data = self._load()
            if not data.get('username') or not data.get('password'):
                raise LoginRefused('no_credentials')
            now = self._clock()
            if auto:
                if data.get('blocked'):
                    raise LoginRefused('blocked')
                if now - float(data.get('lastAutoAt') or 0) < self._auto_interval:
                    raise LoginRefused('too_soon')
                data['lastAutoAt'] = now
            else:
                data['blocked'] = False
            self._save(data)
            self._codes = queue.Queue()
            self._login = {'state': 'running', 'at': int(now)}
            creds = (data['username'], data['password'])
        log.info('instagram login started (%s)', 'auto' if auto else 'manual')
        threading.Thread(target=self._run, args=creds, daemon=True).start()
        return self.status()

    def submit_code(self, code):
        code = code.strip() if isinstance(code, str) else ''
        if not CODE_RE.match(code):
            raise ValueError('The code is 6–8 digits.')
        with self._lock:
            if self._login['state'] != 'needs_code':
                raise ValueError('No login is waiting for a code.')
            self._login = {**self._login, 'state': 'running'}
            self._codes.put(code)
        return self.status()

    def forget(self):
        for path in (self._creds_path, self._shot_path):
            try:
                os.remove(path)
            except FileNotFoundError:
                pass

    # worker

    def _set(self, state, **extra):
        with self._lock:
            self._login = {'state': state, 'at': int(self._clock()), **extra}

    def _screenshot(self, driver):
        try:
            driver.screenshot(self._shot_path)
            os.chmod(self._shot_path, 0o600)
        except Exception:  # noqa: BLE001 — a missing screenshot must not hide the error
            log.warning('instagram login: screenshot failed')

    def _fail(self, driver, error):
        if driver is not None:
            self._screenshot(driver)
        if error in BLOCKING:
            self._update(blocked=True)
        log.warning('instagram login failed: %s', error)
        self._set('failed', error=error)

    def _run(self, username, password):
        driver = None
        try:
            driver = self._driver_factory()
            outcome = driver.open_and_submit(username, password)
            attempt = 0
            while outcome == 'code':
                attempt += 1
                if attempt > MAX_CODE_TRIES:
                    self._fail(None, 'code_wrong')
                    return
                if attempt > 1:
                    self._screenshot(driver)  # what Instagram said about the last code
                self._set('needs_code', attempt=attempt, **({'error': 'code_wrong'} if attempt > 1 else {}))
                try:
                    code = self._codes.get(timeout=self._code_timeout)
                except queue.Empty:
                    self._fail(None, 'code_timeout')
                    return
                outcome = driver.submit_code(code)
            if outcome == 'logged_in':
                self._on_cookies(cookies_to_netscape(driver.cookies()))
                try:
                    os.remove(self._shot_path)
                except FileNotFoundError:
                    pass
                log.info('instagram login ok')
                self._set('ok')
            else:
                self._fail(driver, outcome)
        except Exception as e:  # noqa: BLE001
            log.warning('instagram login crashed: %s', type(e).__name__)
            self._fail(driver, 'browser')
        finally:
            if driver is not None:
                try:
                    driver.close()
                except Exception:  # noqa: BLE001
                    pass


# --- real browser ----------------------------------------------------------------

LOGIN_URL = 'https://www.instagram.com/accounts/login/'
# Instagram renames these now and then (2026-11: name="email" / name="pass").
_USERNAME_INPUT = 'input[name="username"], input[name="email"], input[autocomplete*="username"]'
_PASSWORD_INPUT = 'input[type="password"]'
_DISMISS = ('Not now', 'Not Now', 'Allow all cookies', 'Decline optional cookies')
_CODE_INPUTS = ('input[name="verificationCode"]', 'input[name="security_code"]',
                'input[autocomplete="one-time-code"]', 'input[inputmode="numeric"]', 'input[type="tel"]',
                'input[type="text"]', 'input[type="number"]')
_CODE_ERRORS = ("isn't right", 'is not right', 'incorrect', 'not valid', 'invalid', 'expired', 'try again')
_SUBMIT_LABELS = ('Confirm', 'Submit', 'Continue', 'Next')
_SMS_LABELS = ('Text message', 'SMS', 'Phone')
_SEND_LABELS = ('Send security code', 'Send code', 'Continue', 'Next')


class PlaywrightDriver:
    """Drives instagram.com in headless Chromium. Selectors and text live here only."""

    def __init__(self):
        from playwright.sync_api import sync_playwright
        self._pw = sync_playwright().start()
        self._browser = self._pw.chromium.launch(headless=True)
        self._ctx = self._browser.new_context(locale='en-US', viewport={'width': 1280, 'height': 900})
        self._page = self._ctx.new_page()
        self._page.set_default_timeout(15_000)

    # helpers

    def _text(self):
        try:
            return self._page.inner_text('body', timeout=5_000)[:8000]
        except Exception:  # noqa: BLE001
            return ''

    def _has_session(self):
        return any(c.get('name') == 'sessionid' and c.get('value') for c in self._ctx.cookies('https://www.instagram.com'))

    def _click_text(self, labels):
        for label in labels:
            loc = self._page.get_by_role('button', name=label, exact=True)
            if loc.count() and loc.first.is_visible():
                loc.first.click()
                return True
        return False

    def _pick_sms(self, text):
        """On a "where should we send the code?" page, choose SMS and send."""
        t = text.lower()
        if 'send' not in t or not any(s.lower() in t for s in _SMS_LABELS):
            return False
        for label in _SMS_LABELS:
            loc = self._page.get_by_text(label, exact=False)
            if loc.count() and loc.first.is_visible():
                loc.first.click()
                break
        return self._click_text(_SEND_LABELS)

    def _classify(self):
        text = self._text()
        outcome = classify_page(self._page.url, text)
        if outcome == 'unknown' and self._has_session():
            return 'logged_in', text
        if outcome == 'logged_in' and not self._has_session():
            return 'unknown', text
        return outcome, text

    def _wait(self, after_code=False, timeout=45):
        end = time.time() + timeout
        outcome, seen = 'unknown', None
        while time.time() < end:
            time.sleep(1.5)
            self._click_text(_DISMISS[2:])  # cookie banner
            outcome, text = self._classify()
            page = (urlparse(self._page.url).path, outcome)
            if page != seen:  # path only — no query string, no page text
                log.info('instagram login page %s -> %s', *page)
                seen = page
            if outcome == 'checkpoint' and self._pick_sms(text):
                continue
            if after_code and outcome == 'code':
                if any(e in text.lower() for e in _CODE_ERRORS):
                    return 'code'
                continue
            if outcome != 'unknown':
                if outcome == 'logged_in':
                    self._click_text(_DISMISS[:2])
                return outcome
        return outcome

    # driver protocol

    def open_and_submit(self, username, password):
        self._page.goto(LOGIN_URL, wait_until='domcontentloaded')
        time.sleep(2)
        self._click_text(_DISMISS[2:])
        self._page.locator(_USERNAME_INPUT).first.fill(username)
        self._page.locator(_PASSWORD_INPUT).first.fill(password)
        self._page.locator(_PASSWORD_INPUT).first.press('Enter')
        return self._wait()

    def _describe_form(self):
        """Input attributes and button names on the page, for the log. No values, no page text."""
        try:
            return self._page.evaluate("""() => ({
                inputs: [...document.querySelectorAll('input')].filter(i => i.offsetParent !== null).map(i =>
                    [i.name, i.type, i.autocomplete, i.inputMode, i.maxLength].join('/')),
                buttons: [...document.querySelectorAll('button, [role=button]')].filter(b => b.offsetParent !== null)
                    .map(b => (b.innerText || b.getAttribute('aria-label') || '').trim().slice(0, 30)).filter(Boolean),
            })""")
        except Exception:  # noqa: BLE001
            return None

    def submit_code(self, code):
        log.info('instagram code page form: %s', self._describe_form())
        for sel in _CODE_INPUTS:
            loc = self._page.locator(sel)
            if loc.count() and loc.first.is_visible():
                # Type key by key: Meta's code pages may split the code into one box per digit,
                # and fill() would put all digits into the first box.
                loc.first.click()
                loc.first.fill('')
                self._page.keyboard.type(code, delay=120)
                time.sleep(0.5)
                clicked = self._click_text(_SUBMIT_LABELS)
                if not clicked:
                    self._page.keyboard.press('Enter')
                log.info('instagram code typed into %s, submit %s', sel, 'button' if clicked else 'Enter')
                break
        else:
            log.warning('instagram code page: no code input found')
        return self._wait(after_code=True)

    def cookies(self):
        return self._ctx.cookies('https://www.instagram.com')

    def screenshot(self, path):
        self._page.screenshot(path=path, full_page=False)

    def close(self):
        try:
            self._browser.close()
        finally:
            self._pw.stop()
