"""Tests for secmon with simulated events (fake device, night access, SSH from an unknown IP, a new port, ...).
Run: /usr/bin/python3 -m unittest -v packages/secmon/test_secmon.py
Nothing here touches the network, Telegram, pf or the real ~/.secmon: every command output is faked."""
import datetime
import hashlib
import hmac
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import secmon  # noqa: E402

TZ = secmon.ZoneInfo('Asia/Jerusalem')


def at(h, m=0, day=16):
    return datetime.datetime(2026, 12, day, h, m, tzinfo=TZ).timestamp()


MY_MAC = 'da:d3:5d:3c:08:3b'
FRIDGE = 'ac:27:6e:d2:09:e4'
MACBOOK = 'ae:92:15:30:cf:1c'
FAKE = '02:00:00:5e:c0:de'

IFCONFIG = """en0: flags=8863<UP> mtu 1500
\tether da:d3:5d:3c:08:3b
\tinet6 fe80::18f2:b0a1:184b:6962%en0 prefixlen 64 secured scopeid 0xe
\tinet 192.168.1.160 netmask 0xffffff00 broadcast 192.168.1.255
lo0: flags=8049<UP,LOOPBACK> mtu 16384
\tinet 127.0.0.1 netmask 0xff000000
"""
ARP = """? (192.168.1.1) at 60:d8:a4:ee:25:bd on en0 ifscope [ethernet]
? (192.168.1.206) at ae:92:15:30:cf:1c on en0 ifscope [ethernet]
? (192.168.1.242) at ac:27:6e:d2:9:e4 on en0 ifscope [ethernet]
? (192.168.1.250) at 2:0:0:5e:c0:de on en0 ifscope [ethernet]
"""
NDP = """Neighbor                                Linklayer Address  Netif Expire    St Flgs Prbs
fe80::18f5:c5f1:2858:4d7c%en0           ae:92:15:30:cf:1c    en0 14h11m43s S
fe80::99:1%en0                          02:00:00:5e:c0:de    en0 1h S
"""
NETSTAT = """Active Internet connections (including servers)
Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)      rxbytes      txbytes
tcp4       0      0  *.22                   *.*                    LISTEN       0 0
tcp46      0      0  *.3033                 *.*                    LISTEN       0 0
tcp4       0      0  127.0.0.1.3060         *.*                    LISTEN       0 0
tcp4       0      0  *.7000                 *.*                    LISTEN       0 0
"""


def syn(ts, mac, ip, port, myip='192.168.1.160'):
    return '%.6f %s > %s, ethertype IPv4 (0x0800), length 78: %s.55000 > %s.%d: Flags [S], seq 1, win 65535, length 0\n' % (
        ts, mac, MY_MAC, ip, myip, port)


class Base(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='secmon-test-')
        self.home = os.path.join(self.dir, 'secmon')
        self.root = os.path.join(self.dir, 'root')
        self.shared = os.path.join(self.dir, 'shared')
        os.makedirs(os.path.join(self.root, 'results'))
        os.makedirs(os.path.join(self.shared, 'inbox'))
        os.makedirs(os.path.join(self.dir, 'LaunchAgents'))
        os.makedirs(self.home)
        self.nginx = os.path.join(self.dir, 'secmon.log')
        self.env = os.path.join(self.dir, '.env')
        with open(self.env, 'w') as f:
            f.write('TELEGRAM_BOT_TOKEN=123:abc\nTELEGRAM_CHAT_ID=42\n')
        self.cred = os.path.join(self.dir, 'cred.env')
        with open(self.cred, 'w') as f:
            f.write('x')
        os.chmod(self.cred, 0o600)
        self.cfg = {
            'baseline': [{'name': 'מקרר', 'macs': [FRIDGE], 'ips': ['192.168.1.242']},
                         {'name': 'MacBook', 'macs': [MACBOOK], 'ssh': True}],
            'candidates': [{'name': 'iPhone?', 'ips': ['192.168.1.170'], 'macs': []}],
            'root_dir': self.root, 'shared_dir': self.shared, 'nginx_log': self.nginx, 'env_file': self.env,
            'launch_dirs': [os.path.join(self.dir, 'LaunchAgents')], 'ssh_files': [os.path.join(self.dir, 'authorized_keys')],
            'cred_globs': [self.cred],
        }
        with open(os.path.join(self.home, 'config.json'), 'w') as f:
            json.dump(self.cfg, f)
        self.fake = {'arp': ARP, 'ndp': NDP, 'ifconfig': IFCONFIG, 'route': 'gateway: 192.168.1.1\n', 'netstat': NETSTAT,
                     'lsof_listen': '', 'lsof': '', 'who': '', 'last': '', 'logshow': '', 'mcp': '', 'host': ''}
        self.t = at(12)
        self.sent_all = []
        self.run_check(init=True)  # baseline
        with open(os.path.join(self.root, 'syn.log'), 'a'):
            pass
        with open(self.nginx, 'a'):
            pass
        self.run_check()  # first sight of the logs: offsets at the end
        self.ctx.sent.clear()

    def tearDown(self):
        shutil.rmtree(self.dir)

    def run_check(self, init=False, t=None):
        if t is not None:
            self.t = t
        self.ctx = secmon.Ctx(home=self.home, now=self.t, fake=self.fake)
        self.ctx.sent = self.sent_all
        with open(os.path.join(self.root, 'heartbeat'), 'w') as f:
            f.write('1')
        os.utime(os.path.join(self.root, 'heartbeat'), (self.t, self.t))
        return secmon.check(self.ctx, init=init)

    def add_syn(self, *lines):
        with open(os.path.join(self.root, 'syn.log'), 'a') as f:
            f.writelines(lines)

    def messages(self):
        return [p['text'] for m, p in self.ctx.sent if m == 'sendMessage']

    def buttons(self, i=-1):
        p = [p for m, p in self.ctx.sent if m == 'sendMessage'][i]
        return [b['callback_data'] for row in p.get('reply_markup', {}).get('inline_keyboard', []) for b in row]


class AccessTests(Base):
    def test_fake_device_alerts_once_with_buttons(self):
        self.add_syn(syn(self.t - 30, FAKE, '192.168.1.250', 3033), syn(self.t - 20, FAKE, '192.168.1.250', 8080))
        self.run_check(t=self.t + 300)
        msgs = self.messages()
        self.assertEqual(len(msgs), 1, msgs)
        self.assertIn('מכשיר לא מוכר', msgs[0])
        self.assertIn('192.168.1.250', msgs[0])
        self.assertIn(FAKE, msgs[0])
        self.assertIn('API 3033 ×1', msgs[0])
        lines = msgs[0].split('\n')
        self.assertEqual(lines[0], '🔴 מכשיר לא מוכר ניגש ל-API')
        self.assertEqual([l.split(':')[0] for l in lines[1:]], ['מי', 'מה', 'למה'])
        self.assertIn('מה: API 3033 ×1, Dozzle 8080 ×1 · 11:59', msgs[0])
        self.assertEqual([b.split(':')[1] for b in self.buttons()], ['t', 'm', 'b', 'd'])
        # same device again within the window: no second alert
        self.add_syn(syn(self.t + 10, FAKE, '192.168.1.250', 3033))
        self.run_check(t=self.t + 300)
        self.assertEqual(len(self.messages()), 1)

    def test_events_of_one_device_are_one_message(self):
        # unknown device + volume spike in the same run → one short message with both reasons
        self.add_syn(*[syn(self.t - 200 + i * 0.1, FAKE, '192.168.1.250', 3033) for i in range(900)])
        self.run_check(t=self.t + 300)
        msgs = self.messages()
        self.assertEqual(len(msgs), 1, msgs)
        self.assertTrue(msgs[0].startswith('🔴 מכשיר לא מוכר ניגש ל-API\n'), msgs[0])
        self.assertLessEqual(len(msgs[0].split('\n')), 6)
        self.assertIn('למה: מכשיר חדש, לא ברשימת המוכרים · עומס חריג', msgs[0])
        self.assertEqual([b.split(':')[1] for b in self.buttons()], ['t', 'm', 'b', 'd'])
        # mute silences both parts
        tok = self.buttons()[1].split(':')[2]
        secmon.handle_item(self.ctx, {'kind': 'callback', 'act': 'm', 'tok': tok})
        muted = self.ctx.get('alerts.json', {})['muted']
        self.assertIn('unknown:' + FAKE, muted)
        self.assertIn('volume:' + FAKE, muted)
        self.ctx.sent.clear()
        self.add_syn(*[syn(self.t + 2 * 86400 + i * 0.1, FAKE, '192.168.1.250', 3033) for i in range(900)])
        self.run_check(t=self.t + 2 * 86400 + 300)
        self.assertEqual(len(self.messages()), 1)  # mute was 24 h

    def test_baseline_device_daytime_is_quiet(self):
        self.add_syn(syn(self.t - 30, FRIDGE, '192.168.1.242', 80))
        self.run_check(t=self.t + 300)
        self.assertEqual(self.messages(), [])

    def test_candidate_alerts_until_trusted(self):
        self.fake['arp'] = ARP + '? (192.168.1.170) at 5e:11:22:33:44:55 on en0 ifscope [ethernet]\n'
        self.add_syn(syn(self.t - 30, '5e:11:22:33:44:55', '192.168.1.170', 443))
        self.run_check(t=self.t + 300)
        msgs = self.messages()
        self.assertEqual(len(msgs), 1, msgs)
        self.assertIn('מועמד: iPhone?', msgs[0])
        toks = {b.split(':')[1]: b.split(':')[2] for b in self.buttons()}
        secmon.handle_item(self.ctx, {'kind': 'callback', 'act': 't', 'tok': toks['t']})
        cfg = json.load(open(os.path.join(self.home, 'config.json')))
        self.assertEqual(cfg['candidates'], [])
        self.assertIn('5e:11:22:33:44:55', cfg['baseline'][-1]['macs'])
        self.assertEqual(cfg['baseline'][-1]['name'], 'iPhone?')

    def test_unwatched_port_is_ignored(self):
        self.add_syn(syn(self.t - 30, FAKE, '192.168.1.250', 7000))  # AirPlay probe
        self.run_check(t=self.t + 300)
        self.assertEqual(self.messages(), [])

    def test_night_access_by_baseline_device(self):
        n = at(2, 30)
        self.add_syn(syn(n - 30, FRIDGE, '192.168.1.242', 80))
        self.run_check(t=n)
        msgs = self.messages()
        self.assertEqual(len(msgs), 1, msgs)
        self.assertIn('בשעות הלילה', msgs[0])
        self.assertIn('מקרר', msgs[0])
        # again later the same night: deduped
        self.add_syn(syn(n + 600, FRIDGE, '192.168.1.242', 80))
        self.run_check(t=n + 900)
        self.assertEqual(len(self.messages()), 1)

    def test_night_window_edges(self):
        ctx = secmon.Ctx(home=self.home, now=self.t, fake=self.fake)
        self.assertFalse(secmon.in_night(ctx, at(0, 59)))
        self.assertTrue(secmon.in_night(ctx, at(1, 0)))
        self.assertTrue(secmon.in_night(ctx, at(5, 59)))
        self.assertFalse(secmon.in_night(ctx, at(6, 0)))

    def test_unknown_device_at_night_is_one_alert(self):
        n = at(3)
        self.add_syn(syn(n - 30, FAKE, '192.168.1.250', 3033))
        self.run_check(t=n)
        msgs = self.messages()
        self.assertEqual(len(msgs), 1, msgs)
        self.assertIn('בשעות הלילה', msgs[0])

    def test_tunnel_access_unknown_email_then_allowed(self):
        line = '%.3f\t127.0.0.1\t203.0.113.9\tsomeone@example.com\tbrain.chia.so\t443\tGET\t/tasks\t200\tMozilla/5.0 iPhone\n'
        with open(self.nginx, 'a') as f:
            f.write(line % (self.t - 10))
        self.run_check(t=self.t + 300)
        msgs = self.messages()
        self.assertEqual(len(msgs), 1)
        self.assertIn('Cloudflare Access', msgs[0])
        self.assertNotIn(':b:', ' '.join(self.buttons()))  # can't block a remote identity with pf
        cfg = json.load(open(os.path.join(self.home, 'config.json')))
        cfg['allowed_access_emails'] = ['someone@example.com']
        json.dump(cfg, open(os.path.join(self.home, 'config.json'), 'w'))
        with open(self.nginx, 'a') as f:
            f.write(line % (self.t + 400))
        self.ctx.sent.clear()
        self.run_check(t=self.t + 7 * 3600)
        self.assertEqual(self.messages(), [])

    def test_lan_nginx_from_self_is_ignored(self):
        with open(self.nginx, 'a') as f:
            f.write('%.3f\t127.0.0.1\t-\t-\tbrain.local\t80\tPOST\t/fridge/talk\t200\tcurl\n' % (self.t - 5))
            f.write('%.3f\t192.168.1.160\t-\t-\tbrain.local\t443\tGET\t/\t200\tcurl\n' % (self.t - 5))
        self.run_check(t=self.t + 300)
        self.assertEqual(self.messages(), [])

    def test_mcp_night_call(self):
        n = at(2)
        utc = datetime.datetime.fromtimestamp(n - 60, datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000000000Z')
        self.fake['mcp'] = '%s [mcp-access] ok=1 cf=34.1.2.3\n' % utc
        self.run_check(t=n)
        msgs = self.messages()
        self.assertEqual(len(msgs), 1, msgs)
        self.assertIn('MCP', msgs[0])

    def test_volume_spike(self):
        lines = [syn(self.t - 200 + i * 0.1, MACBOOK, '192.168.1.206', 3033) for i in range(900)]
        self.add_syn(*lines)
        self.run_check(t=self.t + 300)
        msgs = self.messages()
        self.assertTrue(any('עומס חריג' in m for m in msgs), msgs)


class SshTests(Base):
    def test_ssh_login_from_unknown_ip(self):
        self.fake['who'] = 'ilyalibin        ttys003  Dec 16 12:01  (192.168.1.250)\n'
        self.run_check(t=self.t + 300)
        msgs = self.messages()
        self.assertEqual(len(msgs), 1, msgs)
        self.assertIn('SSH', msgs[0])
        self.assertIn('192.168.1.250', msgs[0])

    def test_ssh_login_from_macbook_link_local_is_quiet(self):
        self.fake['last'] = 'ilyalibin  ttys001  fe80::18f5:c5f1:2858:4 Wed Dec 16 12:02 - 12:03  (00:01)\n'
        self.run_check(t=self.t + 300)
        self.assertEqual(self.messages(), [])

    def test_existing_logins_at_install_are_not_alerted(self):
        # setUp's init saw no logins; a fresh install with history must stay quiet
        self.fake['last'] = 'ilyalibin  ttys001  fe80::80f:82b0:515c:e3 Mon Dec 14 11:50 - 12:32  (00:41)\n'
        shutil.rmtree(self.home + '/state')
        self.run_check(init=True)
        self.ctx.sent.clear()
        self.run_check(t=self.t + 300)
        self.assertEqual(self.messages(), [])

    def test_ssh_fail_spike(self):
        self.fake['logshow'] = ''.join('2026-12-16 12:0%d:00.000 A  sshd-session[%d:3d2596f] (libsystem_info.dylib) Retrieve User by Name\n'
                                       % (i % 10, 1000 + i) for i in range(12))
        self.run_check(t=self.t + 300)
        msgs = self.messages()
        self.assertTrue(any('גל ניסיונות SSH' in m for m in msgs), msgs)

    def test_sudo_spike(self):
        self.fake['logshow'] = ''.join('2026-12-16 12:00:0%d.000 Df sudo[%d:3d25ca3] Reading config\n' % (i, 500 + i) for i in range(7))
        self.run_check(t=self.t + 300)
        self.assertTrue(any('sudo' in m for m in self.messages()))


class ChangeTests(Base):
    def test_new_lan_port_alert_and_accept(self):
        self.fake['netstat'] = NETSTAT + 'tcp4       0      0  *.4444                 *.*                    LISTEN       0 0\n'
        self.fake['lsof_listen'] = 'COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\nnc 999 ilyalibin 3u IPv4 0x1 0t0 TCP *:4444 (LISTEN)\n'
        self.run_check(t=self.t + 300)
        msgs = self.messages()
        self.assertEqual(len(msgs), 1, msgs)
        self.assertIn('*:4444', msgs[0])
        self.assertIn('nc', msgs[0])
        tok = self.buttons()[0].split(':')[2]
        rec = self.ctx.get('tokens.json', {})[tok]
        secmon.handle_item(self.ctx, {'kind': 'callback', 'act': 'a', 'tok': tok})
        self.ctx.sent.clear()
        self.run_check(t=self.t + 2 * 86400)
        self.assertEqual(self.messages(), [], rec)

    def test_new_loopback_port_is_quiet(self):
        self.fake['netstat'] = NETSTAT + 'tcp4       0      0  127.0.0.1.55555        *.*                    LISTEN       0 0\n'
        self.run_check(t=self.t + 300)
        self.assertEqual(self.messages(), [])

    def test_new_launch_agent_and_changed_authorized_keys(self):
        with open(os.path.join(self.dir, 'LaunchAgents', 'com.evil.plist'), 'w') as f:
            f.write('<plist/>')
        with open(os.path.join(self.dir, 'authorized_keys'), 'w') as f:
            f.write('ssh-ed25519 AAAA test\n')
        self.run_check(t=self.t + 300)
        msgs = self.messages()
        self.assertTrue(any('LaunchAgent' in m and 'com.evil.plist' in m for m in msgs), msgs)
        self.assertTrue(any('authorized_keys' in m for m in msgs), msgs)
        # removal is accepted silently
        os.remove(os.path.join(self.dir, 'LaunchAgents', 'com.evil.plist'))
        self.ctx.sent.clear()
        self.run_check(t=self.t + 600)
        self.assertFalse(any('com.evil' in m for m in self.messages()))

    def test_credential_becomes_world_readable(self):
        os.chmod(self.cred, 0o644)
        self.run_check(t=self.t + 300)
        msgs = self.messages()
        self.assertEqual(len(msgs), 1, msgs)
        self.assertIn('chmod 600', msgs[0])

    def test_pause_suppresses_alerts(self):
        cfg = json.load(open(os.path.join(self.home, 'config.json')))
        cfg['paused_until'] = self.t + 3600
        json.dump(cfg, open(os.path.join(self.home, 'config.json'), 'w'))
        self.add_syn(syn(self.t - 30, FAKE, '192.168.1.250', 3033))
        self.run_check(t=self.t + 300)
        self.assertEqual(self.messages(), [])
        hb = json.load(open(os.path.join(self.shared, 'heartbeat.json')))
        self.assertTrue(hb['paused'])


class ActionTests(Base):
    def alert_for_fake(self):
        self.add_syn(syn(self.t - 30, FAKE, '192.168.1.250', 3033))
        self.run_check(t=self.t + 300)
        return {b.split(':')[1]: b.split(':')[2] for b in self.buttons()}

    def test_trust_adds_to_baseline(self):
        toks = self.alert_for_fake()
        secmon.handle_item(self.ctx, {'kind': 'callback', 'act': 't', 'tok': toks['t']})
        cfg = json.load(open(os.path.join(self.home, 'config.json')))
        self.assertIn(FAKE, [m for e in cfg['baseline'] for m in e.get('macs', [])])
        self.ctx.sent.clear()
        self.add_syn(syn(self.t + 7 * 3600, FAKE, '192.168.1.250', 3033))
        self.run_check(t=self.t + 7 * 3600 + 60)
        self.assertEqual(self.messages(), [])

    def test_block_unknown_device_writes_root_request(self):
        toks = self.alert_for_fake()
        done = []

        stop = []

        def fake_root():  # plays the root helper: answer every spool request
            while not stop:
                for n in os.listdir(self.ctx.spool):
                    if n.endswith('.req'):
                        line = open(os.path.join(self.ctx.spool, n)).read().split()
                        done.append(line)
                        os.remove(os.path.join(self.ctx.spool, n))
                        open(os.path.join(self.root, 'results', line[4]), 'w').write('ok blocked %s 0 0' % line[1])
                time.sleep(0.05)
        th = threading.Thread(target=fake_root)
        th.start()
        txt = secmon.handle_item(self.ctx, {'kind': 'callback', 'act': 'b', 'tok': toks['b']})
        stop.append(1)
        th.join()
        self.assertEqual(sorted(d[1] for d in done), ['192.168.1.250', 'fe80::99:1'])
        self.assertTrue(txt.startswith('⛔'), txt)
        self.assertEqual(done[0][0], 'block')
        self.assertIn(done[0][1], ('192.168.1.250', 'fe80::99:1'))
        self.assertEqual(done[0][3], '0')  # not forced
        self.assertTrue(any(b.startswith('sm:u:') for b in self.buttons()))
        log = [json.loads(l) for l in open(self.ctx.sp('blocks.jsonl'))]
        self.assertEqual(log[-1]['op'], 'block')

    def test_block_baseline_device_needs_second_tap(self):
        n = at(2, 30)
        self.add_syn(syn(n - 30, FRIDGE, '192.168.1.242', 80))
        self.run_check(t=n)
        toks = {b.split(':')[1]: b.split(':')[2] for b in self.buttons()}
        txt = secmon.handle_item(self.ctx, {'kind': 'callback', 'act': 'b', 'tok': toks['b']})
        self.assertIn('לחסום בכל זאת', txt)
        self.assertEqual(os.listdir(self.ctx.spool), [])  # nothing requested yet
        confirm = [b for b in self.buttons() if b.startswith('sm:B:')]
        self.assertEqual(len(confirm), 1)

    def test_block_gateway_needs_second_tap(self):
        ctx = secmon.Ctx(home=self.home, now=self.t, fake=self.fake)
        net = secmon.Net(ctx)
        self.assertIn('ראוטר', secmon.protected_reason(ctx, net, {'ip': '192.168.1.1', 'mac': ''}))
        self.assertIn('Mac mini', secmon.protected_reason(ctx, net, {'ip': '192.168.1.160', 'mac': ''}))
        self.assertEqual(secmon.protected_reason(ctx, net, {'ip': '192.168.1.250', 'mac': FAKE}), '')

    def test_simulate_is_test_only(self):
        ctx = secmon.Ctx(home=self.home, now=self.t, fake=self.fake)
        secmon.simulate(ctx)
        texts = [p['text'] for m, p in ctx.sent]
        self.assertEqual(len(texts), 4)
        self.assertTrue(all(t.startswith('🧪 בדיקה') for t in texts))
        toks = [b['callback_data'].split(':') for m, p in ctx.sent for row in p['reply_markup']['inline_keyboard'] for b in row]
        block = [t for t in toks if t[1] == 'b'][0]
        txt = secmon.handle_item(ctx, {'kind': 'callback', 'act': 'b', 'tok': block[2]})
        self.assertIn('בפועל לא נחסם כלום', txt)
        self.assertEqual(os.listdir(ctx.spool), [])
        trust = [t for t in toks if t[1] == 't'][0]
        secmon.handle_item(ctx, {'kind': 'callback', 'act': 't', 'tok': trust[2]})
        cfg = json.load(open(os.path.join(self.home, 'config.json')))
        self.assertNotIn(FAKE, [m for e in cfg['baseline'] for m in e.get('macs', [])])

    def test_inbox_signature(self):
        toks = self.alert_for_fake()
        ts = int(self.t * 1000)
        key = hashlib.sha256(b'secmon:123:abc').digest()
        good = hmac.new(key, ('%d|callback|d|%s' % (ts, toks['d'])).encode(), hashlib.sha256).hexdigest()
        inbox = os.path.join(self.shared, 'inbox')
        json.dump({'ts': ts, 'kind': 'callback', 'act': 'd', 'tok': toks['d'], 'sig': 'bad'}, open(os.path.join(inbox, '1.json'), 'w'))
        json.dump({'ts': ts, 'kind': 'callback', 'act': 'd', 'tok': toks['d'], 'sig': good}, open(os.path.join(inbox, '2.json'), 'w'))
        json.dump({'ts': ts, 'kind': 'callback', 'act': 'd', 'tok': toks['d'], 'sig': good}, open(os.path.join(inbox, '3.json'), 'w'))  # replay
        self.ctx.sent.clear()
        self.assertEqual(secmon.process_inbox(self.ctx), 1)
        self.assertEqual(len(self.ctx.sent), 1)
        self.assertIn('פרטים', self.ctx.sent[0][1]['text'])
        self.assertEqual(os.listdir(inbox), [])

    def test_signature_matches_bot_implementation(self):
        # The same vector is asserted in packages/telegram/src/secmon-sign.test.ts
        key = secmon.sign_key('123:abc')
        sig = hmac.new(key, b'1765880000000|callback|b|a1b2c3d4e5f6', hashlib.sha256).hexdigest()
        self.assertEqual(sig, SIG_VECTOR)

    def test_stale_token(self):
        ctx = secmon.Ctx(home=self.home, now=self.t, fake=self.fake)
        self.assertEqual(secmon.handle_item(ctx, {'kind': 'callback', 'act': 'b', 'tok': 'nope'}), 'stale')


def fake_dig(table, calls=None):
    """dig stand-in: maps the query name (last arg, or 'x:<ip>' for -x) to its +short output."""
    def run(cmd):
        q = 'x:' + cmd[-1] if '-x' in cmd else cmd[-1]
        if calls is not None:
            calls.append(q)
        v = table.get(q, '')
        if isinstance(v, Exception):
            raise v
        return v
    return run


ANTHROPIC_DIG = {
    '10.120.79.160.origin.asn.cymru.com': '"399358 | 160.79.120.0/23 | US | arin | 2023-09-14"\n',
    'AS399358.asn.cymru.com': '"399358 | US | arin | 2023-09-20 | ANTHROPIC - Anthropic, PBC, US"\n',
    'x:160.79.120.10': 'api.anthropic.com.\n',
    '9.113.0.203.origin.asn.cymru.com': '"64500 | 203.0.113.0/24 | CN | apnic | 2020-01-01"\n',
    'AS64500.asn.cymru.com': '"64500 | CN | apnic | 2020-01-01 | EVILNET-AS Some Hosting Ltd, CN"\n',
}


class IpInfoTests(Base):
    def ctx2(self, dig=None, rdap=None, calls=None):
        self.fake['dig'] = fake_dig(dig if dig is not None else ANTHROPIC_DIG, calls)
        if rdap is not None:
            self.fake['rdap'] = rdap
        return secmon.Ctx(home=self.home, now=self.t, fake=self.fake)

    def test_public_ip_owner_asn_ptr_known_service(self):
        ctx = self.ctx2()
        self.assertEqual(secmon.ip_label(ctx, '160.79.120.10'),
                         '160.79.120.10 · Anthropic, PBC (AS399358) · api.anthropic.com · ✅ שירות מוכר: Anthropic')

    def test_unknown_public_ip_shows_country_not_known(self):
        ctx = self.ctx2()
        self.assertEqual(secmon.ip_info(ctx, '203.0.113.9'), 'EVILNET-AS Some Hosting Ltd (AS64500) · CN')

    def test_cached_on_disk_for_7_days(self):
        calls = []
        ctx = self.ctx2(calls=calls)
        secmon.ip_info(ctx, '160.79.120.10')
        secmon.save_ipinfo(ctx)
        self.assertEqual(len(calls), 3)
        ctx = secmon.Ctx(home=self.home, now=self.t + 6 * 86400, fake=self.fake)
        self.assertIn('Anthropic', secmon.ip_info(ctx, '160.79.120.10'))
        self.assertEqual(len(calls), 3)  # from the cache
        ctx = secmon.Ctx(home=self.home, now=self.t + 8 * 86400, fake=self.fake)
        secmon.ip_info(ctx, '160.79.120.10')
        self.assertEqual(len(calls), 6)  # expired: looked up again

    def test_lookup_failure_is_unknown_and_retried_after_an_hour(self):
        calls = []
        ctx = self.ctx2(dig={'9.113.0.203.origin.asn.cymru.com': OSError('timeout')}, rdap=lambda url: None, calls=calls)
        self.assertEqual(secmon.ip_info(ctx, '203.0.113.9'), 'unknown')
        secmon.save_ipinfo(ctx)
        n = len(calls)
        ctx = secmon.Ctx(home=self.home, now=self.t + 600, fake=self.fake)
        self.assertEqual(secmon.ip_info(ctx, '203.0.113.9'), 'unknown')
        self.assertEqual(len(calls), n)
        ctx = secmon.Ctx(home=self.home, now=self.t + 3700, fake=self.fake)
        secmon.ip_info(ctx, '203.0.113.9')
        self.assertGreater(len(calls), n)

    def test_rdap_fallback_when_cymru_has_no_name(self):
        rdap = {'name': 'NET-1', 'arin_originas0_originautnums': [36459],
                'entities': [{'roles': ['registrant'], 'vcardArray': ['vcard', [['version', {}, 'text', '4.0'],
                                                                             ['fn', {}, 'text', 'GitHub, Inc.']]]}]}
        ctx = self.ctx2(dig={}, rdap=lambda url: rdap)
        self.assertEqual(secmon.ip_info(ctx, '140.82.112.3'), 'GitHub, Inc. (AS36459) · ✅ שירות מוכר: GitHub')

    def test_rdap_raising_is_unknown(self):
        def boom(url):
            raise ValueError('bad json')
        ctx = self.ctx2(dig={}, rdap=boom)
        self.assertEqual(secmon.ip_info(ctx, '140.82.112.3'), 'unknown')

    def test_ipv6_cymru_query(self):
        calls = []
        ctx = self.ctx2(dig={}, rdap=lambda url: None, calls=calls)
        secmon.ip_info(ctx, '2001:4860::2')
        self.assertTrue(calls[0].endswith('.origin6.asn.cymru.com'))
        self.assertTrue(calls[0].startswith('2.0.0.0.'))

    def test_known_service_word_boundary(self):
        ctx = self.ctx2()
        self.assertEqual(secmon.known_service(ctx, {'org': 'Pineapple Hosting'}), '')
        self.assertEqual(secmon.known_service(ctx, {'ptr': 'a1.icloud.com'}), 'Apple')
        self.assertEqual(secmon.known_service(ctx, {'asn': 13335}), 'Cloudflare')

    def test_lan_ips(self):
        ctx = self.ctx2()
        net = secmon.Net(ctx)
        self.assertEqual(secmon.ip_info(ctx, '192.168.1.242', net), 'מקרר')        # baseline name
        self.assertEqual(secmon.ip_info(ctx, '192.168.1.170', net), 'מועמד: iPhone?')
        self.assertEqual(secmon.ip_info(ctx, '192.168.1.160', net), 'ה-Mac mini עצמו')
        self.fake['host'] = '250.1.168.192.in-addr.arpa domain name pointer Kids-iPad.lan.\n'
        self.assertEqual(secmon.ip_info(ctx, '192.168.1.250', net), 'Kids-iPad.lan · MAC אקראי (פרטיות)')
        self.fake['host'] = ''
        self.assertEqual(secmon.ip_info(ctx, '192.168.1.99', net), 'רשת מקומית, unknown')

    def test_oui_vendor_from_local_file(self):
        oui = os.path.join(self.dir, 'oui.txt')
        with open(oui, 'w') as f:
            f.write('60-D8-A4   (hex)\t\tVantiva Connected Home\nAC:27:6E\tEspressif\tEspressif Inc.\n')
        self.cfg['oui_file'] = oui
        with open(os.path.join(self.home, 'config.json'), 'w') as f:
            json.dump(self.cfg, f)
        ctx = self.ctx2()
        self.assertEqual(secmon.mac_vendor(ctx, '60:d8:a4:ee:25:bd'), 'Vantiva Connected Home')
        self.assertEqual(secmon.mac_vendor(ctx, 'ac:27:6e:d2:09:e4'), 'Espressif Inc.')
        self.assertEqual(secmon.mac_vendor(ctx, '00:11:22:33:44:55'), '')
        net = secmon.Net(ctx)
        self.assertEqual(secmon.ip_info(ctx, '192.168.1.1', net), 'הראוטר · Vantiva Connected Home')

    def test_mcp_night_alert_names_the_owner(self):
        n = at(2)
        utc = datetime.datetime.fromtimestamp(n - 60, datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000000000Z')
        self.fake['mcp'] = '%s [mcp-access] ok=1 cf=160.79.120.10\n' % utc
        self.fake['dig'] = fake_dig(ANTHROPIC_DIG)
        self.run_check(t=n)
        msgs = self.messages()
        self.assertEqual(len(msgs), 1, msgs)
        self.assertIn('מי: 160.79.120.10 · Anthropic, PBC (AS399358) · api.anthropic.com · ✅ שירות מוכר: Anthropic', msgs[0])
        self.assertTrue(msgs[0].startswith('🌙 שימוש ב-MCP בלילה\n'))
        self.assertIn('160.79.120.10', json.load(open(os.path.join(self.home, 'state', 'ipinfo.json'))))

    def mcp_lines(self, *items):
        out = ''
        for ts, ip in items:
            utc = datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000000000Z')
            out += '%s [mcp-access] ok=1 cf=%s\n' % (utc, ip)
        return out

    def test_anthropic_range_beats_asn_lookup(self):
        calls = []
        ctx = self.ctx2(calls=calls)
        self.assertEqual(secmon.ip_info(ctx, '160.79.106.190'),
                         'Anthropic — שרתי claude.ai (connector) · ✅ שירות מוכר: Anthropic')
        self.assertEqual(calls, [])

    def test_mcp_scheduled_task_window_is_quiet(self):
        n = at(4, 10)
        self.fake['mcp'] = self.mcp_lines((at(3, 45), '160.79.106.190'), (at(4, 2), '160.79.106.37'))
        self.run_check(t=n)
        self.assertEqual(self.messages(), [])

    def test_mcp_in_window_from_other_ip_still_alerts(self):
        n = at(4, 10)
        self.fake['mcp'] = self.mcp_lines((at(4, 2), '160.79.106.37'), (at(4, 3), '203.0.113.9'))
        self.run_check(t=n)
        msgs = self.messages()
        self.assertEqual(len(msgs), 1, msgs)
        self.assertIn('203.0.113.9', msgs[0])
        self.assertNotIn('160.79.106.37', msgs[0])

    def test_mcp_anthropic_outside_window_alerts(self):
        n = at(2, 10)
        self.fake['mcp'] = self.mcp_lines((at(2, 2), '160.79.106.37'))
        self.run_check(t=n)
        msgs = self.messages()
        self.assertEqual(len(msgs), 1, msgs)
        self.assertIn('Anthropic — שרתי claude.ai', msgs[0])

    def test_mcp_too_many_calls_in_window_alerts(self):
        n = at(4, 30)
        self.fake['mcp'] = self.mcp_lines(*[(at(4, 0) + i, '160.79.106.37') for i in range(101)])
        self.run_check(t=n)
        self.assertEqual(len(self.messages()), 1)

    def test_alert_still_sent_when_lookups_fail(self):
        def broken(cmd):
            raise RuntimeError('dig exploded')
        self.fake['dig'] = broken
        self.fake['rdap'] = lambda url: (_ for _ in ()).throw(OSError('down'))
        utc = datetime.datetime.fromtimestamp(self.t + 200, datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000000000Z')
        line = '%.3f\t127.0.0.1\t198.51.100.7\tstranger@x.com\tbrain.chia.so\t443\tGET\t/\t200\tcurl\n' % (self.t + 200)
        with open(self.nginx, 'a') as f:
            f.write(line)
        self.run_check(t=self.t + 300)
        msgs = self.messages()
        self.assertEqual(len(msgs), 1, msgs)
        self.assertIn('מי: stranger@x.com (Cloudflare Access) · 198.51.100.7 · unknown', msgs[0])

    def test_details_lists_who_each_ip_is(self):
        self.fake['dig'] = fake_dig(ANTHROPIC_DIG)
        with open(os.path.join(self.home, 'state', 'events.jsonl'), 'w') as f:
            f.write(json.dumps({'ts': self.t, 'last': self.t, 'mac': '', 'ip': '203.0.113.9', 'port': 443, 'via': 'tunnel',
                                'n': 2, 'email': '', 'sample': 'GET /'}) + '\n')
        ctx = secmon.Ctx(home=self.home, now=self.t, fake=self.fake)
        txt = secmon.details_text(ctx, secmon.Net(ctx), {'target': {'key': '203.0.113.9', 'ip': '203.0.113.9', 'ips': []}})
        self.assertIn('— מי זה:\n203.0.113.9 · EVILNET-AS Some Hosting Ltd (AS64500) · CN', txt)


class ParseTests(unittest.TestCase):
    def test_spoofed_cf_header_from_lan_is_not_tunnel(self):
        e = secmon.parse_nginx_line('1.0\t192.168.1.250\t8.8.8.8\tme@x.com\tbrain.local\t443\tGET\t/\t200\tcurl')
        self.assertEqual((e['via'], e['ip']), ('nginx', '192.168.1.250'))

    def test_syn_ipv6(self):
        e = secmon.parse_syn_line('1765900001.123456 22:99:a5:a9:26:da > da:d3:5d:3c:08:3b, ethertype IPv6 (0x86dd), length 74: '
                                  'fe80::80f:82b0:515c:e386.55001 > fe80::18f2:b0a1:184b:6962.22: Flags [S], seq 1, win 65535, length 0')
        self.assertEqual((e['ip'], e['mac'], e['port']), ('fe80::80f:82b0:515c:e386', '22:99:a5:a9:26:da', 22))

    def test_mac_norm(self):
        self.assertEqual(secmon.norm_mac('ac:27:6e:d2:9:e4'), 'ac:27:6e:d2:09:e4')

    def test_listeners(self):
        l = secmon.parse_listeners(NETSTAT, '')
        self.assertEqual(set(l), {'*:22', '*:3033', '*:7000'})


SIG_VECTOR = hmac.new(hashlib.sha256(b'secmon:123:abc').digest(), b'1765880000000|callback|b|a1b2c3d4e5f6', hashlib.sha256).hexdigest()

if __name__ == '__main__':
    unittest.main()
