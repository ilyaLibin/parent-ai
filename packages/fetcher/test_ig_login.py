import json
import os
import stat
import time

import pytest

from ig_login import (
    LoginBusy, LoginManager, LoginRefused, classify_page, cookies_to_netscape, normalize_username,
)


class FakeDriver:
    """Plays back a list of page outcomes; records what it was asked to do."""

    def __init__(self, outcomes):
        self.outcomes = list(outcomes)
        self.codes = []
        self.closed = False

    def open_and_submit(self, username, password):
        return self.outcomes.pop(0)

    def submit_code(self, code):
        self.codes.append(code)
        return self.outcomes.pop(0)

    def cookies(self):
        return [{'name': 'sessionid', 'value': 'abc', 'domain': '.instagram.com', 'path': '/',
                 'expires': 2000000000, 'secure': True}]

    def screenshot(self, path):
        with open(path, 'wb') as f:
            f.write(b'png')

    def close(self):
        self.closed = True


class Clock:
    def __init__(self):
        self.now = 1_000_000.0

    def __call__(self):
        return self.now


def make(tmp_path, outcomes, **kw):
    saved = []
    driver = FakeDriver(outcomes)
    m = LoginManager(str(tmp_path), lambda: driver, on_cookies=saved.append, **kw)
    return m, driver, saved


def wait_state(m, *states, timeout=3):
    end = time.time() + timeout
    while time.time() < end:
        s = m.status()['login']
        if s['state'] in states:
            return s
        time.sleep(0.01)
    raise AssertionError(f'state stayed {m.status()["login"]}')


def test_cookies_to_netscape():
    text = cookies_to_netscape([
        {'name': 'sessionid', 'value': 'abc', 'domain': '.instagram.com', 'path': '/', 'expires': 2000000000, 'secure': True},
        {'name': 'csrftoken', 'value': 'x', 'domain': 'www.instagram.com', 'path': '/', 'expires': -1, 'secure': False},
        {'name': 'other', 'value': 'y', 'domain': '.facebook.com', 'path': '/', 'expires': 5, 'secure': True},
    ])
    lines = text.splitlines()
    assert lines[0] == '# Netscape HTTP Cookie File'
    assert '.instagram.com\tTRUE\t/\tTRUE\t2000000000\tsessionid\tabc' in lines
    assert 'www.instagram.com\tFALSE\t/\tFALSE\t0\tcsrftoken\tx' in lines
    assert not any('facebook' in line for line in lines)


def test_classify_page():
    assert classify_page('https://www.instagram.com/accounts/login/two_factor?next=/', '') == 'code'
    assert classify_page('https://www.instagram.com/challenge/action/', 'Enter the code we sent to +972') == 'code'
    assert classify_page('https://www.instagram.com/challenge/action/', 'Enter the 6-digit security code') == 'code'
    assert classify_page('https://www.instagram.com/challenge/action/', 'We suspect automated behavior') == 'checkpoint'
    assert classify_page('https://www.instagram.com/accounts/login/', 'Sorry, your password was incorrect.') == 'bad_password'
    assert classify_page('https://www.instagram.com/', 'Home Search Explore Reels') == 'logged_in'
    assert classify_page('https://www.instagram.com/accounts/onetap/?next=%2F', 'Save your login info?') == 'logged_in'
    assert classify_page('https://www.instagram.com/accounts/login/', 'Log in') == 'unknown'


def test_normalize_username():
    assert normalize_username(' @burner.user ') == 'burner.user'
    assert normalize_username('a b') is None
    assert normalize_username('') is None
    assert normalize_username('x' * 31) is None


def test_save_credentials_validates(tmp_path):
    m, _, _ = make(tmp_path, ['logged_in'])
    with pytest.raises(ValueError):
        m.save_credentials('burner', '')
    with pytest.raises(ValueError):
        m.save_credentials('a b', 'pw')
    assert not os.path.exists(tmp_path / 'instagram-login.json')
    m.save_credentials('@burner.user', 'secret')
    path = tmp_path / 'instagram-login.json'
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
    assert json.loads(path.read_text())['username'] == 'burner.user'
    wait_state(m, 'ok')


def test_login_ok_writes_cookies(tmp_path):
    m, driver, saved = make(tmp_path, ['logged_in'])
    m.save_credentials('burner', 'secret')
    wait_state(m, 'ok')
    assert len(saved) == 1 and 'sessionid\tabc' in saved[0]
    assert driver.closed


def test_code_flow_wrong_then_right(tmp_path):
    m, driver, saved = make(tmp_path, ['code', 'code', 'logged_in'])
    m.save_credentials('burner', 'secret')
    s = wait_state(m, 'needs_code')
    assert s['attempt'] == 1 and 'error' not in s
    m.submit_code('111111')
    end = time.time() + 3
    while m.status()['login'].get('attempt') != 2 and time.time() < end:
        time.sleep(0.01)
    s = m.status()['login']
    assert s['state'] == 'needs_code' and s['error'] == 'code_wrong' and s['attempt'] == 2
    m.submit_code('222222')
    wait_state(m, 'ok')
    assert driver.codes == ['111111', '222222'] and len(saved) == 1


def test_submit_code_rejects_bad_input(tmp_path):
    m, _, _ = make(tmp_path, ['code', 'logged_in'])
    with pytest.raises(ValueError):
        m.submit_code('123456')  # nothing waiting
    m.save_credentials('burner', 'secret')
    wait_state(m, 'needs_code')
    with pytest.raises(ValueError):
        m.submit_code('12ab56')
    m.submit_code('123456')
    wait_state(m, 'ok')


def test_three_wrong_codes_fail_without_block(tmp_path):
    m, _, _ = make(tmp_path, ['code', 'code', 'code', 'code'])
    m.save_credentials('burner', 'secret')
    for code in ('111111', '222222', '333333'):
        wait_state(m, 'needs_code')
        m.submit_code(code)
        time.sleep(0.05)
    s = wait_state(m, 'failed')
    assert s['error'] == 'code_wrong'
    m.start(auto=True)  # not blocked


def test_code_timeout_fails_without_block(tmp_path):
    m, driver, _ = make(tmp_path, ['code', 'logged_in'], code_timeout=0.2)
    m.save_credentials('burner', 'secret')
    s = wait_state(m, 'failed')
    assert s['error'] == 'code_timeout' and driver.closed
    m.start(auto=True)
    wait_state(m, 'ok')


def test_bad_password_blocks_auto(tmp_path):
    m, _, _ = make(tmp_path, ['bad_password', 'logged_in'])
    m.save_credentials('burner', 'wrong')
    s = wait_state(m, 'failed')
    assert s['error'] == 'bad_password' and s['hasScreenshot']
    with pytest.raises(LoginRefused) as e:
        m.start(auto=True)
    assert e.value.reason == 'blocked'
    m.start(auto=False)
    wait_state(m, 'ok')


def test_auto_limit(tmp_path):
    clock = Clock()
    m, _, _ = make(tmp_path, ['logged_in', 'logged_in', 'logged_in'], clock=clock)
    m.save_credentials('burner', 'secret')
    wait_state(m, 'ok')
    m.start(auto=True)
    wait_state(m, 'ok')
    clock.now += 60
    with pytest.raises(LoginRefused) as e:
        m.start(auto=True)
    assert e.value.reason == 'too_soon'
    clock.now += 1800
    m.start(auto=True)
    wait_state(m, 'ok')


def test_no_credentials_refused(tmp_path):
    m, _, _ = make(tmp_path, [])
    with pytest.raises(LoginRefused) as e:
        m.start(auto=True)
    assert e.value.reason == 'no_credentials'


def test_busy(tmp_path):
    m, _, _ = make(tmp_path, ['code', 'logged_in'])
    m.save_credentials('burner', 'secret')
    wait_state(m, 'needs_code')
    with pytest.raises(LoginBusy):
        m.start(auto=False)
    m.submit_code('123456')
    wait_state(m, 'ok')


def test_fresh_manager_is_idle_even_if_blocked_persisted(tmp_path):
    (tmp_path / 'instagram-login.json').write_text(json.dumps(
        {'username': 'burner', 'password': 'pw', 'blocked': True, 'lastAutoAt': 1}))
    m, _, _ = make(tmp_path, [])
    s = m.status()
    assert s['login']['state'] == 'idle' and s['username'] == 'burner' and s['hasPassword']


def test_status_never_contains_password(tmp_path):
    m, _, _ = make(tmp_path, ['bad_password'])
    m.save_credentials('burner', 'sup3r-secret')
    wait_state(m, 'failed')
    assert 'sup3r-secret' not in json.dumps(m.status())


def test_forget(tmp_path):
    m, _, _ = make(tmp_path, ['bad_password'])
    m.save_credentials('burner', 'secret')
    wait_state(m, 'failed')
    m.forget()
    s = m.status()
    assert s['username'] is None and not s['hasPassword'] and not s['login']['hasScreenshot']


def test_driver_crash_is_failed_browser(tmp_path):
    class Boom(FakeDriver):
        def open_and_submit(self, username, password):
            raise RuntimeError('chromium died')
    m = LoginManager(str(tmp_path), lambda: Boom([]), on_cookies=lambda t: None)
    m.save_credentials('burner', 'secret')
    s = wait_state(m, 'failed')
    assert s['error'] == 'browser'
    m.start(auto=True)  # a crash doesn't block


def test_classify_loading_challenge_page_waits():
    # Instagram's splash (logo + "from Meta") shows while the challenge page loads.
    assert classify_page('https://www.instagram.com/challenge/AbC123/', '') == 'unknown'
    assert classify_page('https://www.instagram.com/auth_platform/codeentry/', 'from\nMeta') == 'unknown'
    assert classify_page('https://www.instagram.com/challenge/AbC123/',
                         'Help us confirm it\'s you. We suspect automated behavior on your account.') == 'checkpoint'


def test_wrong_code_saves_screenshot(tmp_path):
    m, _, _ = make(tmp_path, ['code', 'code', 'logged_in'])
    m.save_credentials('burner', 'secret')
    assert wait_state(m, 'needs_code')['hasScreenshot']  # shows what Instagram asked for
    m.submit_code('111111')
    end = time.time() + 3
    while m.status()['login'].get('attempt') != 2 and time.time() < end:
        time.sleep(0.01)
    s = m.status()['login']
    assert s['error'] == 'code_wrong' and s['hasScreenshot']
    assert stat.S_IMODE(os.stat(m.screenshot_path).st_mode) == 0o600
    m.submit_code('222222')
    wait_state(m, 'ok')
