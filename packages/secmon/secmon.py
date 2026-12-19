#!/usr/bin/python3
"""secmon — security monitor for the Mac mini. Stdlib only (Python 3.9+), no LLM anywhere.

Runs as the user (LaunchAgents):
  secmon.py check          every 5 min (so.chia.secmon): collect, compare, alert to Telegram
  secmon.py actions-loop   always on (so.chia.secmon.actions): Telegram button presses, via the api inbox
Commands for the owner:
  secmon.py status | pause [hours] | resume | disable | enable | trust <ip|mac> [name] | block <ip> | unblock <ip>
  secmon.py init           take the baseline silently (install does this)
  secmon.py simulate       send TEST alerts for fake events (buttons work, nothing real is blocked or trusted)

Alerts go straight to api.telegram.org with the bot token from ~/parent-ai/.env, so they don't depend on the
Docker stack being watched. Button presses reach the bot (the only getUpdates consumer), which signs them
(HMAC with a key derived from the bot token) and posts them to the api, which drops them as files in
<data>/secmon/inbox; actions-loop verifies the signature and the per-alert token before doing anything.
Blocking needs the root helper (root/secmon-root.sh): requests go through ~/.secmon/spool.
"""
import datetime
import fcntl
import glob
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import stat
import subprocess
import sys
import time
import urllib.parse
import urllib.request

try:
    from zoneinfo import ZoneInfo
except ImportError:  # pragma: no cover
    ZoneInfo = None

VERSION = 1
HOME = os.path.expanduser('~')
DOCKER = '/usr/local/bin/docker'

DEFAULT_CONFIG = {
    'tz': 'Asia/Jerusalem',
    'night': ['01:00', '06:00'],
    'interval_minutes': 5,
    # Baseline devices: matched by MAC (preferred) or IPv4. "ssh": true = may log in over SSH.
    'baseline': [],
    # Possible baseline devices not confirmed yet: they still alert (with this label) until "That's me".
    'candidates': [],
    # Cloudflare Access identities (emails) allowed through brain.chia.so.
    'allowed_access_emails': [],
    'watched_ports': {'22': 'SSH', '80': 'nginx (http)', '443': 'dashboard (https)', '445': 'SMB', '139': 'SMB',
                      '3033': 'API', '3333': 'dashboard', '8080': 'Dozzle', '5050': 'TTS', '8787': 'bearwith-api',
                      '548': 'AFP', '5900': 'Screen Sharing', '3283': 'ARD'},
    # LAN listeners never treated as services (AirPlay, Kerberos, Continuity).
    'ignore_ports': [88, 5000, 7000],
    'ignore_listen_procs': ['rapportd', 'ControlCe', 'sharingd', 'identitys'],
    'dedupe_hours': 6,
    'change_realert_hours': 24,
    'ssh_fail_threshold': 10,     # SSH connections without a login (and not from an SSH-allowed device) in 15 min
    'ssh_syn_threshold': 15,      # SYNs to port 22 from one device in 15 min (root helper)
    'sudo_threshold': 6,          # sudo invocations in 15 min
    'spike_min': 400,             # requests/connections per 10 min before a spike is even possible
    'spike_factor': 5,            # ... and this many times the device's own p95
    'block_hours': 24,
    'paused_until': 0,
    'env_file': '~/parent-ai/.env',
    'shared_dir': '~/parent-ai/data/secmon',
    'root_dir': '/var/log/secmon',
    'nginx_log': '/opt/homebrew/var/log/nginx/secmon.log',
    'mcp_container': 'parent-ai-mcp-1',
    # Night MCP calls that are expected: the owner's claude.ai scheduled tasks that use the connector. A night call is
    # not alerted when it falls in one of these windows (local time) AND every caller IP is in Anthropic's range, and
    # there are at most mcp_expected_max of them. secmon can't read the claude.ai schedule, so mirror it here.
    # Morning brief: cron 06:01 UTC, but claude.ai starts it ~4 h early (fired 04:01, connector warm-up 03:45).
    'mcp_expected': [{'name': 'Morning brief', 'from': '03:30', 'to': '04:45'}],
    'mcp_expected_max': 100,
    'launch_dirs': ['~/Library/LaunchAgents', '/Library/LaunchAgents', '/Library/LaunchDaemons'],
    'ssh_files': ['~/.ssh/authorized_keys', '~/.ssh/authorized_keys2', '/etc/ssh/sshd_config', '/etc/ssh/sshd_config.d/*'],
    # IP owner lookups (Team Cymru DNS + RDAP fallback, reverse DNS), cached in state/ipinfo.json.
    'ipinfo': True,
    'ipinfo_ttl_days': 7,
    'oui_file': '~/.secmon/oui.txt',  # optional IEEE oui.txt or Wireshark manuf file, for MAC vendors
    # Well-known services: an IP whose ASN or owner/PTR name matches is labelled "known service".
    'known_services': [
        # 160.79.104.0/21 is Anthropic's published egress range (claude.ai connectors, scheduled tasks). Part of it is
        # announced through Google (AS396982), so ASN lookups say "Google LLC" — the range wins over the lookup.
        {'name': 'Anthropic', 'asns': [399358], 'words': ['anthropic'], 'cidrs': ['160.79.104.0/21'],
         'range_label': 'Anthropic — שרתי claude.ai (connector)'},
        {'name': 'Cloudflare', 'asns': [13335, 209242], 'words': ['cloudflare']},
        {'name': 'Google', 'asns': [15169, 396982, 19527, 36040, 36492], 'words': ['google', '1e100', 'googleusercontent']},
        {'name': 'Apple', 'asns': [714, 6185], 'words': ['apple', 'icloud']},
        {'name': 'Telegram', 'asns': [62041, 62014, 59930, 44907, 211157], 'words': ['telegram']},
        {'name': 'GitHub', 'asns': [36459], 'words': ['github']},
    ],
    'cred_globs': ['~/parent-ai/.env', '~/parent-ai/.env.*', '~/.browser-runner/runner.env', '~/.browser-runner',
                   '~/.cloudflared/*.json', '~/.cloudflared/cert.pem', '~/.ssh', '~/.ssh/id_*', '~/.ssh/parent_ai_deploy',
                   '~/browser-agent/OWNER.md', '~/parent-ai/fetcher_state', '~/parent-ai/fetcher_state/*',
                   '~/parent-ai/auth_state/creds.json', '~/parent-ai/data/messages.db', '~/.secmon', '~/.secmon/config.json',
                   '~/.docker/config.json', '~/.claude/.credentials.json', '~/.netrc', '~/.aws/credentials'],
}

ACTION_LABELS = {
    't': '✅ זה אני / מהימן', 'm': '🔕 השתק', 'b': '⛔ חסום 24ש', 'B': '⚠️ כן, חסום בכל זאת', 'u': '🔓 בטל חסימה',
    'd': '📄 פרטים', 'a': '✅ תקין, אשר', 'p': '⏸ השהה 24ש', 'r': '▶️ חדש ניטור', 'x': '✖️ ביטול',
}


# ---------------------------------------------------------------- basics

def expand(p):
    return os.path.expanduser(p)


def now_ts():
    return time.time()


def atomic_write(path, data, mode=0o600):
    tmp = path + '.tmp%d' % os.getpid()
    with open(tmp, 'w') as f:
        f.write(data)
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def load_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def norm_mac(mac):
    if not mac:
        return ''
    parts = mac.lower().split(':')
    if len(parts) != 6:
        return ''
    try:
        return ':'.join('%02x' % int(p, 16) for p in parts)
    except ValueError:
        return ''


def norm_ip(ip):
    if not ip:
        return ''
    ip = ip.strip().strip('[]').split('%')[0].lower()
    try:
        a = ipaddress.ip_address(ip)
    except ValueError:
        return ''
    if a.version == 6 and a.ipv4_mapped:
        return str(a.ipv4_mapped)
    return str(a)


def is_private(ip):
    try:
        a = ipaddress.ip_address(ip)
    except ValueError:
        return False
    return a.is_private or a.is_link_local or a.is_loopback


LAN_NETS = [ipaddress.ip_network(n) for n in ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16',
                                               '100.64.0.0/10', 'fc00::/7', 'fe80::/10')]


def is_lan(ip):
    """RFC1918, link-local, CGNAT, ULA: addresses only a local device can have (Python's is_private also
    counts documentation ranges etc.)."""
    try:
        a = ipaddress.ip_address(ip)
    except ValueError:
        return False
    return any(a in n for n in LAN_NETS if n.version == a.version)


class Ctx:
    """Paths, config, state and the command runner. Tests build one on a temp dir with fake commands."""

    def __init__(self, home=None, now=None, fake=None, test=False):
        self.home = home or os.environ.get('SECMON_HOME') or os.path.join(HOME, '.secmon')
        self.state_dir = os.path.join(self.home, 'state')
        self.spool = os.path.join(self.home, 'spool')
        for d in (self.home, self.state_dir, self.spool):
            os.makedirs(d, exist_ok=True)
            os.chmod(d, 0o700)
        self.config_path = os.path.join(self.home, 'config.json')
        cfg = dict(DEFAULT_CONFIG)
        cfg.update(load_json(self.config_path, {}))
        self.cfg = cfg
        self._now = now
        self.fake = fake  # dict: command key -> output, for tests
        self.test = test
        self.sent = []    # messages sent (tests read this)
        self.shared = expand(cfg['shared_dir'])
        self.root_dir = cfg['root_dir']
        self.tz = ZoneInfo(cfg.get('tz') or 'Asia/Jerusalem') if ZoneInfo else None
        self._neigh = None
        self._ipinfo = None        # cache (state/ipinfo.json), loaded on first use
        self._ipinfo_dirty = False
        self._lookup_budget = None  # deadline for network lookups in this process
        self._oui = None

    # time
    def now(self):
        return self._now if self._now is not None else now_ts()

    def local(self, ts):
        return datetime.datetime.fromtimestamp(ts, self.tz)

    def fmt_time(self, ts):
        return self.local(ts).strftime('%d.%m %H:%M')

    # state files
    def sp(self, name):
        return os.path.join(self.state_dir, name)

    def get(self, name, default):
        return load_json(self.sp(name), default)

    def put(self, name, data):
        atomic_write(self.sp(name), json.dumps(data, ensure_ascii=False, indent=1))

    def save_config(self):
        current = load_json(self.config_path, {})
        current.update({k: self.cfg[k] for k in ('baseline', 'candidates', 'allowed_access_emails', 'paused_until')})
        atomic_write(self.config_path, json.dumps(current, ensure_ascii=False, indent=2))

    def log(self, msg):
        path = self.sp('secmon.log')
        try:
            if os.path.exists(path) and os.path.getsize(path) > 2_000_000:
                os.replace(path, path + '.1')
            with open(path, 'a') as f:
                f.write('%s %s\n' % (datetime.datetime.now().strftime('%F %T'), msg))
        except OSError:
            pass

    # commands
    def sh(self, key, cmd, timeout=20):
        if self.fake is not None:
            v = self.fake.get(key, '')
            return v(cmd) if callable(v) else v
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout,
                               env=dict(os.environ, PATH='/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin'))
            return r.stdout
        except (OSError, subprocess.SubprocessError) as e:
            self.log('command %s failed: %s' % (key, e))
            return ''


    def http_json(self, key, url, timeout=2):
        if self.fake is not None:
            v = self.fake.get(key)
            return v(url) if callable(v) else v
        try:
            req = urllib.request.Request(url, headers={'Accept': 'application/rdap+json, application/json', 'User-Agent': 'secmon'})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read(500_000).decode('utf-8', 'replace'))
        except Exception as e:  # noqa: BLE001
            self.log('http %s failed: %s' % (key, str(e)[:120]))
            return None


# ---------------------------------------------------------------- IP owner (who is this IP?)
# Deterministic, no LLM: Team Cymru's DNS (origin/asn TXT), RDAP if that has no name, reverse DNS.
# Every lookup is short (≤2 s), the whole process gets a small time budget, failures show "unknown"
# and never stop an alert. Results are cached for ipinfo_ttl_days (failures for 1 h).

LOOKUP_BUDGET_S = 15
UNKNOWN = 'unknown'


def _dig(ctx, *args):
    out = ctx.sh('dig', ['dig', '+short', '+time=2', '+tries=1'] + list(args), timeout=5)
    return [l.strip().strip('"').strip() for l in (out or '').splitlines() if l.strip() and not l.startswith(';')]


def cymru_lookup(ctx, ip):
    """{'asn', 'prefix', 'cc', 'org'} from origin(6).asn.cymru.com + AS<n>.asn.cymru.com, or {}."""
    a = ipaddress.ip_address(ip)
    if a.version == 4:
        q = '.'.join(reversed(str(a).split('.'))) + '.origin.asn.cymru.com'
    else:
        q = '.'.join(reversed(a.exploded.replace(':', ''))) + '.origin6.asn.cymru.com'
    rows = _dig(ctx, 'TXT', q)
    if not rows:
        return {}
    f = [x.strip() for x in rows[0].split('|')]
    asn = (f[0].split() or [''])[0]
    if not asn.isdigit():
        return {}
    out = {'asn': int(asn), 'prefix': f[1] if len(f) > 1 else '', 'cc': f[2] if len(f) > 2 else ''}
    rows = _dig(ctx, 'TXT', 'AS%s.asn.cymru.com' % asn)
    if rows:
        g = [x.strip() for x in rows[0].split('|')]
        if len(g) >= 5 and g[4]:
            out['org'] = cymru_org_name(g[4])
    return out


def cymru_org_name(s):
    """'ANTHROPIC - Anthropic, PBC, US' -> 'Anthropic, PBC'; 'CLOUDFLARENET, US' -> 'CLOUDFLARENET'."""
    s = re.sub(r',\s*[A-Z]{2}$', '', s.strip())
    if ' - ' in s:
        s = s.split(' - ', 1)[1]
    return s.strip()


def rdap_lookup(ctx, ip):
    d = ctx.http_json('rdap', 'https://rdap.org/ip/%s' % ip, timeout=2)
    if not isinstance(d, dict):
        return {}
    out = {}
    for e in d.get('entities') or []:
        if not isinstance(e, dict) or not ({'registrant', 'administrative'} & set(e.get('roles') or [])):
            continue
        for item in (e.get('vcardArray') or [None, []])[1]:
            if isinstance(item, list) and len(item) >= 4 and item[0] == 'fn' and isinstance(item[3], str):
                out['org'] = item[3].strip()
                break
        if out.get('org'):
            break
    if not out.get('org') and isinstance(d.get('name'), str):
        out['org'] = d['name']
    asns = d.get('arin_originas0_originautnums') or []
    if asns and str(asns[0]).isdigit():
        out['asn'] = int(asns[0])
    if isinstance(d.get('country'), str):
        out['cc'] = d['country']
    return out


def ptr_lookup(ctx, ip):
    rows = _dig(ctx, '-x', ip)
    for r in rows:
        if re.match(r'^[A-Za-z0-9._-]+\.?$', r):
            return r.rstrip('.')
    return ''


def known_range(ctx, ip):
    """The known_services entry whose published CIDRs contain ip, or None."""
    try:
        a = ipaddress.ip_address(norm_ip(ip))
    except ValueError:
        return None
    for svc in ctx.cfg.get('known_services') or []:
        for c in svc.get('cidrs') or []:
            try:
                if a in ipaddress.ip_network(c, strict=False):
                    return svc
            except ValueError:
                continue
    return None


def known_service(ctx, info):
    text = ' '.join(str(info.get(k) or '') for k in ('org', 'ptr')).lower()
    for svc in ctx.cfg.get('known_services') or []:
        if info.get('asn') and info['asn'] in (svc.get('asns') or []):
            return svc.get('name', '')
        if any(re.search(r'(^|[^a-z0-9])%s([^a-z0-9]|$)' % re.escape(w.lower()), text) for w in svc.get('words') or []):
            return svc.get('name', '')
    return ''


def ipinfo_cache(ctx):
    if ctx._ipinfo is None:
        ctx._ipinfo = ctx.get('ipinfo.json', {})
    return ctx._ipinfo


def save_ipinfo(ctx):
    if not ctx._ipinfo_dirty or ctx._ipinfo is None:
        return
    ttl = ctx.cfg.get('ipinfo_ttl_days', 7) * 86400
    now = ctx.now()
    keep = {k: v for k, v in ctx._ipinfo.items() if now - v.get('ts', 0) < ttl}
    if len(keep) > 3000:
        keep = dict(sorted(keep.items(), key=lambda kv: -kv[1].get('ts', 0))[:3000])
    try:
        ctx.put('ipinfo.json', keep)
        ctx._ipinfo_dirty = False
    except OSError:
        pass


def public_ip_info(ctx, ip):
    """Cached owner facts for a public IP: {'asn','org','cc','ptr','ok'} (ok False = lookup failed)."""
    cache = ipinfo_cache(ctx)
    now = ctx.now()
    hit = cache.get(ip)
    ttl = ctx.cfg.get('ipinfo_ttl_days', 7) * 86400 if (hit or {}).get('ok') else 3600
    if hit and now - hit.get('ts', 0) < ttl:
        return hit
    if not ctx.cfg.get('ipinfo', True):
        return {'ok': False}
    if ctx._lookup_budget is None:
        ctx._lookup_budget = time.monotonic() + LOOKUP_BUDGET_S
    if time.monotonic() > ctx._lookup_budget:
        return {'ok': False}  # out of time this run: not cached, next run tries again
    info = {}
    try:
        info.update(cymru_lookup(ctx, ip))
    except Exception as e:  # noqa: BLE001
        ctx.log('cymru %s failed: %s' % (ip, e))
    if not info.get('org') and time.monotonic() < ctx._lookup_budget:
        try:
            r = rdap_lookup(ctx, ip)
            info.update({k: v for k, v in r.items() if v and not info.get(k)})
        except Exception as e:  # noqa: BLE001
            ctx.log('rdap %s failed: %s' % (ip, e))
    try:
        info['ptr'] = ptr_lookup(ctx, ip) if time.monotonic() < ctx._lookup_budget else ''
    except Exception:  # noqa: BLE001
        info['ptr'] = ''
    info['ok'] = bool(info.get('org') or info.get('asn') or info.get('ptr'))
    info['ts'] = now
    cache[ip] = info
    ctx._ipinfo_dirty = True
    return info


def load_oui(ctx):
    if ctx._oui is None:
        ctx._oui = {}
        try:
            with open(expand(ctx.cfg.get('oui_file') or ''), errors='replace') as f:
                for line in f:
                    m = (re.match(r'^([0-9A-Fa-f]{2})-([0-9A-Fa-f]{2})-([0-9A-Fa-f]{2})\s+\(hex\)\s+(.+)$', line)
                         or re.match(r'^([0-9A-Fa-f]{2}):([0-9A-Fa-f]{2}):([0-9A-Fa-f]{2})\t(?:\S+\t)?(.+)$', line))
                    if m:
                        ctx._oui[':'.join(m.group(i) for i in (1, 2, 3)).lower()] = m.group(4).strip()
        except OSError:
            pass
    return ctx._oui


def mac_vendor(ctx, mac):
    mac = norm_mac(mac)
    if not mac:
        return ''
    v = load_oui(ctx).get(mac[:8])
    if v:
        return v
    if int(mac[:2], 16) & 0x02:
        return 'MAC אקראי (פרטיות)'
    return ''


def ip_info(ctx, ip, net=None, mac=''):
    """Short 'who is this' for an IP, without the IP itself. Never raises; 'unknown' when nothing is known."""
    try:
        ip = norm_ip(ip)
        if not ip:
            return UNKNOWN
        a = ipaddress.ip_address(ip)
        if a.is_loopback or (net is not None and net.is_self(ip)):
            return 'ה-Mac mini עצמו'
        if is_lan(ip):
            mac = mac or (net.mac_of(ip) if net is not None else '')
            entry, kind = device_entry(ctx.cfg, ip, mac)
            if entry and entry.get('name'):
                return ('מועמד: ' if kind == 'candidate' else '') + entry['name']
            parts = []
            if net is not None and ip in net.gateways:
                parts.append('הראוטר')
            host = hostname_of(ctx, ip, net.gateways) if net is not None else ''
            if host:
                parts.append(host)
            vendor = mac_vendor(ctx, mac)
            if vendor:
                parts.append(vendor)
            return ' · '.join(parts) or 'רשת מקומית, %s' % UNKNOWN
        if a.is_multicast or a.is_reserved or a.is_unspecified:
            return 'כתובת מיוחדת'
        svc = known_range(ctx, ip)
        if svc:
            return '%s · ✅ שירות מוכר: %s' % (svc.get('range_label') or svc.get('name', ''), svc.get('name', ''))
        info = public_ip_info(ctx, ip)
        if not info.get('ok'):
            return UNKNOWN
        parts = []
        org = info.get('org') or ''
        if org or info.get('asn'):
            parts.append(('%s (AS%s)' % (org, info['asn']) if org and info.get('asn') else org or 'AS%s' % info['asn']))
        if info.get('ptr'):
            parts.append(info['ptr'])
        svc = known_service(ctx, info)
        if svc:
            parts.append('✅ שירות מוכר: %s' % svc)
        elif info.get('cc'):
            parts.append(info['cc'])
        return ' · '.join(parts) or UNKNOWN
    except Exception as e:  # noqa: BLE001
        ctx.log('ip_info %s failed: %s' % (ip, e))
        return UNKNOWN


def ip_label(ctx, ip, net=None, mac=''):
    """'160.79.104.10 · Anthropic, PBC (AS399358) · ✅ שירות מוכר: Anthropic'"""
    return '%s · %s' % (ip, ip_info(ctx, ip, net, mac)) if ip else UNKNOWN


def ip_labels(ctx, ips, net=None, limit=5):
    ips = [i for i in ips if i]
    out = [ip_label(ctx, i, net) for i in ips[:limit]]
    if len(ips) > limit:
        out.append('+%d נוספים' % (len(ips) - limit))
    return out


# ---------------------------------------------------------------- network identity

def parse_neighbors(arp_out, ndp_out):
    """ip -> mac from `arp -an` and `ndp -an`."""
    out = {}
    for line in arp_out.splitlines():
        m = re.match(r'\S+ \(([\d.]+)\) at ([0-9a-f:]+) on (\S+)', line)
        if m:
            mac = norm_mac(m.group(2))
            if mac and mac != 'ff:ff:ff:ff:ff:ff' and not mac.startswith('01:00:5e'):
                out[m.group(1)] = mac
    for line in ndp_out.splitlines()[1:]:
        f = line.split()
        if len(f) >= 3 and ':' in f[0]:
            mac = norm_mac(f[1])
            if mac and f[2] not in ('lo0', 'awdl0', 'llw0') and not f[2].startswith('utun'):
                out[norm_ip(f[0])] = mac
    return out


def parse_self(ifconfig_out, route_out):
    ips, macs, gws = {'127.0.0.1', '::1'}, set(), set()
    for line in ifconfig_out.splitlines():
        f = line.split()
        if len(f) >= 2 and f[0] in ('inet', 'inet6'):
            ip = norm_ip(f[1])
            if ip:
                ips.add(ip)
        if len(f) >= 2 and f[0] == 'ether':
            m = norm_mac(f[1])
            if m:
                macs.add(m)
    for line in route_out.splitlines():
        m = re.search(r'gateway:\s*(\S+)', line)
        if m and norm_ip(m.group(1)):
            gws.add(norm_ip(m.group(1)))
    return ips, macs, gws


class Net:
    def __init__(self, ctx):
        self.ctx = ctx
        self.neigh = parse_neighbors(ctx.sh('arp', ['arp', '-an']), ctx.sh('ndp', ['ndp', '-an']))
        self.self_ips, self.self_macs, self.gateways = parse_self(
            ctx.sh('ifconfig', ['ifconfig']),
            ctx.sh('route', ['route', '-n', 'get', 'default']) + ctx.sh('route6', ['route', '-n', 'get', '-inet6', 'default']))
        self.gateway_macs = {self.neigh[g] for g in self.gateways if g in self.neigh}

    def mac_of(self, ip):
        return self.neigh.get(norm_ip(ip), '')

    def ips_of(self, mac):
        return sorted(ip for ip, m in self.neigh.items() if m == mac)

    def is_self(self, ip='', mac=''):
        return (ip and norm_ip(ip) in self.self_ips) or (mac and mac in self.self_macs)


def device_entry(cfg, ip='', mac='', email=''):
    """(entry, kind) where kind is 'baseline' / 'candidate' / None."""
    ip = norm_ip(ip)
    for kind in ('baseline', 'candidates'):
        for e in cfg.get(kind, []):
            macs = [norm_mac(m) for m in e.get('macs', [])]
            if mac and mac in macs:
                return e, kind.rstrip('s') if kind == 'candidates' else kind
            if ip and ip in [norm_ip(i) for i in e.get('ips', [])] and (not mac or not macs):
                return e, 'candidate' if kind == 'candidates' else kind
    if email and email.lower() in [x.lower() for x in cfg.get('allowed_access_emails', [])]:
        return {'name': email, 'ssh': False}, 'baseline'
    return None, None


def device_key(ip='', mac='', email=''):
    if email:
        return 'cf:' + email.lower()
    return mac or norm_ip(ip) or 'unknown'


# ---------------------------------------------------------------- event sources

SYN_RE = re.compile(r'^(\d+\.\d+) ([0-9a-f:]+) > ([0-9a-f:]+), ethertype IPv[46] \(0x[0-9a-f]+\), length \d+: '
                    r'(\S+)\.(\d+) > (\S+)\.(\d+): Flags \[S\]')


def parse_syn_line(line):
    m = SYN_RE.match(line)
    if not m:
        return None
    return {'ts': float(m.group(1)), 'mac': norm_mac(m.group(2)), 'ip': norm_ip(m.group(4)),
            'port': int(m.group(7)), 'via': 'syn'}


def parse_nginx_line(line):
    # $msec \t $remote_addr \t $http_cf_connecting_ip \t $http_cf_access_authenticated_user_email \t $host \t
    # $server_port \t $request_method \t $uri \t $status \t $http_user_agent  (see nginx/secmon-log.conf)
    f = line.rstrip('\n').split('\t')
    if len(f) < 9:
        return None
    try:
        ts = float(f[0])
    except ValueError:
        return None
    cf_ip = f[2] if f[2] != '-' else ''
    email = f[3] if f[3] != '-' else ''
    ev = {'ts': ts, 'ip': norm_ip(f[1]), 'port': int(f[5]) if f[5].isdigit() else 443, 'host': f[4],
          'method': f[6], 'uri': f[7][:120], 'status': f[8], 'ua': (f[9] if len(f) > 9 else '')[:160], 'via': 'nginx'}
    if cf_ip and ev['ip'] in ('127.0.0.1', '::1'):  # through the Cloudflare tunnel (cloudflared -> 127.0.0.1); a LAN client's own CF header is ignored
        ev.update({'via': 'tunnel', 'ip': norm_ip(cf_ip), 'email': email})
    return ev


def read_new_lines(ctx, path, offsets, name, max_bytes=8_000_000):
    """Lines appended to path since the last run; handles rotation to path.1 and truncation."""
    off = offsets.get(name)
    try:
        st = os.stat(path)
    except OSError:
        return []
    lines = []
    if off is None:
        offsets[name] = {'ino': st.st_ino, 'pos': st.st_size}  # first sight: start at the end
        return []
    if off['ino'] != st.st_ino:
        try:
            st1 = os.stat(path + '.1')
            if st1.st_ino == off['ino']:
                with open(path + '.1', 'rb') as f:
                    f.seek(off['pos'])
                    lines += f.read(max_bytes).decode('utf-8', 'replace').splitlines()
        except OSError:
            pass
        off = {'ino': st.st_ino, 'pos': 0}
    if st.st_size < off['pos']:
        off['pos'] = 0
    with open(path, 'rb') as f:
        f.seek(off['pos'])
        data = f.read(max_bytes)
    end = data.rfind(b'\n') + 1
    lines += data[:end].decode('utf-8', 'replace').splitlines()
    offsets[name] = {'ino': st.st_ino, 'pos': off['pos'] + end}
    return lines


def mcp_events(ctx, since_ts):
    """[mcp-access] lines from the mcp container (claude.ai connector calls through mcp.chia.so)."""
    since = datetime.datetime.fromtimestamp(since_ts, datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    out = ctx.sh('mcp', [DOCKER, 'logs', '--timestamps', '--since', since, ctx.cfg['mcp_container']], timeout=20)
    evs = []
    for line in out.splitlines():
        if '[mcp-access]' not in line:
            continue
        m = re.match(r'^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)', line)
        if not m:
            continue
        ts = datetime.datetime.strptime(m.group(1), '%Y-%m-%dT%H:%M:%S').replace(tzinfo=datetime.timezone.utc).timestamp()
        ok = ' ok=1' in line
        ip = re.search(r' cf=(\S+)', line)
        evs.append({'ts': ts, 'ip': norm_ip(ip.group(1)) if ip else '', 'port': 3034, 'via': 'mcp', 'ok': ok})
    return evs


def lsof_events(ctx, net, ports):
    """Live TCP connections to the watched ports (catches access when the root helper isn't installed)."""
    out = ctx.sh('lsof', ['lsof', '-nP', '-iTCP', '-sTCP:ESTABLISHED'])
    seen, evs = set(), []
    for line in out.splitlines()[1:]:
        m = re.search(r'TCP (\S+):(\d+)->(\S+):(\d+) \(ESTABLISHED\)', line)
        if not m:
            continue
        lport, rip = int(m.group(2)), norm_ip(m.group(3))
        if lport not in ports or not rip or net.is_self(rip):
            continue
        if (rip, lport) in seen:
            continue
        seen.add((rip, lport))
        evs.append({'ts': ctx.now(), 'ip': rip, 'mac': net.mac_of(rip), 'port': lport, 'via': 'conn'})
    return evs


WHO_RE = re.compile(r'^(\S+)\s+(tty\S+)\s+(?:\w{3}\s+)?(\w{3}\s+\d+\s+\d\d:\d\d)(?:\s+-\s+\S+)?\s*(?:\((.*?)\)|(\S+))?')


def parse_logins(who_out, last_out):
    """SSH-ish logins (with a remote host) from `who` and `last`: list of dicts key/user/tty/host."""
    res = {}
    for line in who_out.splitlines():
        m = re.match(r'^(\S+)\s+(tty\S+)\s+(\w{3}\s+\d+\s+\d\d:\d\d)\s*\((.+)\)', line)
        if m:
            key = '%s|%s|%s' % (m.group(1), m.group(2), ' '.join(m.group(3).split()))
            res[key] = {'key': key, 'user': m.group(1), 'tty': m.group(2), 'when': m.group(3), 'host': m.group(4)}
    for line in last_out.splitlines():
        m = re.match(r'^(\S+)\s+(tty\S+)\s+(\S+)\s+\w{3} (\w{3}\s+\d+\s+\d\d:\d\d)', line)
        if not m or m.group(3) in ('console',) or re.match(r'^\w{3}$', m.group(3)):
            continue
        key = '%s|%s|%s' % (m.group(1), m.group(2), ' '.join(m.group(4).split()))
        if key not in res:
            res[key] = {'key': key, 'user': m.group(1), 'tty': m.group(2), 'when': m.group(4), 'host': m.group(3)}
    return list(res.values())


def resolve_login_host(host, net):
    """Login host (maybe truncated by `last`) -> (ip, mac)."""
    h = host.split('%')[0].lower()
    ip = norm_ip(h)
    if ip and ip in net.neigh:
        return ip, net.neigh[ip]
    if len(h) >= 8:  # `last` cuts long IPv6 hosts: match the prefix in the neighbour table
        for nip, mac in net.neigh.items():
            if nip.startswith(h):
                return nip, mac
    return ip or h, ''


def log_counts(out):
    """(ssh connections, sudo invocations) from `log show` compact output."""
    ssh_pids, sudo = set(), 0
    for line in out.splitlines():
        m = re.search(r'\ssshd-session\[(\d+)', line)
        if m:
            ssh_pids.add(m.group(1))
        if re.search(r'\ssudo\[\d+:[0-9a-fx]+\] Reading config', line):
            sudo += 1
    return len(ssh_pids), sudo


def parse_listeners(netstat_out, lsof_out):
    """Non-loopback TCP listeners: {'<bind>:<port>': proc or ''}."""
    procs = {}
    for line in lsof_out.splitlines()[1:]:
        f = line.split()
        m = re.search(r'TCP (\S+):(\d+) \(LISTEN\)', line)
        if m and f:
            procs[m.group(2)] = f[0]
    res = {}
    for line in netstat_out.splitlines():
        f = line.split()
        if len(f) < 6 or not f[0].startswith('tcp') or 'LISTEN' not in line:
            continue
        local = f[3]
        bind, _, port = local.rpartition('.')
        if not port.isdigit():
            continue
        if bind in ('127.0.0.1', '::1') or bind.startswith('127.') or bind.startswith('fe80::1%lo0'):
            continue
        bind = '*' if bind in ('*', '0.0.0.0', '::') else bind
        res['%s:%s' % (bind, port)] = procs.get(port, '')
    return res


def file_hash(path):
    try:
        with open(path, 'rb') as f:
            return hashlib.sha256(f.read()).hexdigest()[:16]
    except OSError:
        return 'unreadable'


def snapshot_files(cfg, launch=True):
    files = {}
    if launch:
        for d in cfg['launch_dirs']:
            for p in sorted(glob.glob(os.path.join(expand(d), '*'))):
                files[p] = file_hash(p)
    return files


def snapshot_ssh(cfg):
    files = {}
    for g in cfg['ssh_files']:
        for p in sorted(glob.glob(expand(g))):
            files[p] = file_hash(p)
    return files


def snapshot_creds(cfg):
    res = {}
    for g in cfg['cred_globs']:
        for p in glob.glob(expand(g)):
            if p.endswith('.pub'):
                continue
            try:
                st = os.stat(p)
            except OSError:
                continue
            res[p] = stat.S_IMODE(st.st_mode)
    return res


def key_fingerprints(path, ctx):
    out = ctx.sh('sshkeygen', ['ssh-keygen', '-lf', path])
    return [' '.join(line.split()[:2] + line.split()[-1:]) for line in out.splitlines() if line.strip()]


# ---------------------------------------------------------------- alerts

class Alert:
    def __init__(self, key, kind, text, actions, target=None, hours=None, why='', keys=None, kinds=None):
        self.key, self.kind, self.text, self.actions, self.target, self.hours = key, kind, text, actions, target or {}, hours
        self.why = why  # the "למה" line alone, so alerts of one device can be merged into one message
        self.keys, self.kinds = keys or [key], kinds or [kind]


def fmt_alert(head, who='', what='', why=''):
    """4–5 short lines: headline, who (owner), what/where/when, why it's flagged. No raw log lines (they're in Details)."""
    lines = [head]
    for label, v in (('מי', who), ('מה', what), ('למה', why)):
        if v:
            lines.append('%s: %s' % (label, v))
    return '\n'.join(lines)


def dev_alert(key, kind, head, who, what, why, actions, target, hours=None):
    return Alert(key, kind, fmt_alert(head, who, what, why), actions, target, hours, why=why)


KIND_RANK = {'unknown': 0, 'sshlogin': 1, 'night': 2, 'spike': 3}


def merge_alerts(alerts):
    """Alerts of the same device in one run → one message (the most serious one leads, every reason listed)."""
    out, by_dev = [], {}
    for a in alerts:
        dk = a.target.get('key') if a.kind in KIND_RANK and a.why else None
        if dk and dk in by_dev:
            by_dev[dk].append(a)
        else:
            out.append([a])
            if dk:
                by_dev[dk] = out[-1]
    merged = []
    for group in out:
        if len(group) == 1:
            merged.append(group[0])
            continue
        group.sort(key=lambda a: KIND_RANK.get(a.kind, 9))
        p = group[0]
        whys = []
        for a in group:
            for w in a.why.split(' · '):
                if w and w not in whys:
                    whys.append(w)
        acts = [c for c in 'tmbd' if any(c in a.actions for a in group)]
        target = {}
        for a in reversed(group):
            target.update(a.target)
        lines = [l for l in p.text.split('\n') if not l.startswith('למה: ')] + ['למה: ' + ' · '.join(whys)]
        merged.append(Alert(p.key, p.kind, '\n'.join(lines), acts, target, p.hours, why=' · '.join(whys),
                            keys=[k for a in group for k in a.keys], kinds=[k for a in group for k in a.kinds]))
    return merged


def hhmm(ctx, ts):
    return ctx.local(ts).strftime('%H:%M')


def span(ctx, first, last):
    return hhmm(ctx, first) + ('' if last - first < 60 else '–' + hhmm(ctx, last))


def in_window(ctx, ts, start, end):
    t = ctx.local(ts).strftime('%H:%M')
    return start <= t < end if start < end else (t >= start or t < end)


def in_night(ctx, ts):
    return in_window(ctx, ts, *ctx.cfg['night'])


def expected_mcp(ctx, e):
    """Name of the configured scheduled task this night MCP call belongs to, or ''."""
    svc = known_range(ctx, e.get('ip', ''))
    if not svc or svc.get('name') != 'Anthropic':
        return ''
    for w in ctx.cfg.get('mcp_expected') or []:
        if w.get('from') and w.get('to') and in_window(ctx, e['ts'], w['from'], w['to']):
            return w.get('name') or 'scheduled task'
    return ''


def night_id(ctx, ts):
    return ctx.local(ts).strftime('%Y-%m-%d')


def svc_name(ctx, port):
    return ctx.cfg['watched_ports'].get(str(port), 'פורט %s' % port)


def hostname_of(ctx, ip, gws):
    if not ip or ':' in ip or not gws:
        return ''
    gw = sorted(g for g in gws if '.' in g)
    out = ctx.sh('host', ['host', '-W', '2', ip, gw[0]] if gw else ['host', '-W', '2', ip], timeout=5)
    m = re.search(r'domain name pointer (\S+)', out)
    return m.group(1).rstrip('.') if m else ''


def describe_device(ctx, dev, net):
    """The 'מי' line: known name or IP · owner (org/ASN, LAN name/vendor) · PTR · ✅ known service."""
    ip, parts = dev.get('ip'), []
    if dev.get('email'):
        parts.append('%s (Cloudflare Access)' % dev['email'])
    if dev.get('label'):
        parts.append(dev['label'])
    if ip and not is_lan(ip):
        parts.append(ip_label(ctx, ip, net))
    elif ip:
        parts.append(ip)
        if not dev.get('label'):
            parts.append(dev.get('hostname') or 'שם ברשת: %s' % UNKNOWN)
    if dev.get('mac') and not dev.get('label'):
        vendor = mac_vendor(ctx, dev['mac'])
        if vendor.startswith('MAC'):
            parts.append('MAC %s (אקראי)' % dev['mac'])
        else:
            parts += ([vendor] if vendor else []) + ['MAC %s' % dev['mac']]
    return ' · '.join(parts) or UNKNOWN


def svc_counts(ctx, evs):
    counts = {}
    for e in evs:
        if e['via'] == 'tunnel':
            name = 'brain.chia.so'
        elif e['via'] == 'mcp':
            name = 'mcp.chia.so'
        else:
            name = '%s %s' % (svc_name(ctx, e['port']), e['port'])
        counts[name] = counts.get(name, 0) + e.get('n', 1)
    return sorted(counts.items(), key=lambda x: -x[1])


def summarize_services(ctx, evs):
    return ', '.join('%s ×%d' % kv for kv in svc_counts(ctx, evs)[:4])


def top_service(ctx, evs):
    """'API' / 'SSH' / 'brain.chia.so' — for the headline."""
    c = svc_counts(ctx, evs)
    if not c:
        return 'Mac mini'
    name = c[0][0]
    return name if name.endswith('.so') else name.rsplit(' ', 1)[0]


def analyze_access(ctx, net, events, alerts):
    """Group access events by device and raise unknown / night / ssh alerts."""
    by_dev = {}
    for e in events:
        mac = e.get('mac') or (net.mac_of(e['ip']) if e.get('ip') and e['via'] not in ('tunnel', 'mcp') else '')
        e['mac'] = mac
        if e['via'] not in ('tunnel', 'mcp') and net.is_self(e.get('ip'), mac):
            continue
        if e['via'] == 'mcp':
            k = 'mcp'
        else:
            k = device_key(e.get('ip'), mac, e.get('email', ''))
        by_dev.setdefault(k, []).append(e)
    for k, evs in by_dev.items():
        e0 = evs[-1]
        entry, kind = device_entry(ctx.cfg, e0.get('ip'), e0.get('mac'), e0.get('email', ''))
        dev = {'key': k, 'ip': e0.get('ip', ''), 'mac': e0.get('mac', ''), 'email': e0.get('email', ''),
               'ips': sorted({e['ip'] for e in evs if e.get('ip')})}
        if entry:
            dev['label'] = ('מועמד: ' if kind == 'candidate' else '') + entry.get('name', '')
        first, last = min(e['ts'] for e in evs), max(e['ts'] for e in evs)
        # MCP: authenticated by its secret path; only night use and bad-secret probing matter.
        if k == 'mcp':
            bad = [e for e in evs if not e.get('ok')]
            night = [e for e in evs if e.get('ok') and in_night(ctx, e['ts'])]
            expected = [e for e in night if expected_mcp(ctx, e)]
            if expected and len(expected) <= ctx.cfg.get('mcp_expected_max', 100):
                names = sorted({expected_mcp(ctx, e) for e in expected})
                ctx.log('mcp: %d night call(s) %s from Anthropic during %s — expected, no alert'
                        % (len(expected), span(ctx, expected[0]['ts'], expected[-1]['ts']), ', '.join(names)))
                night = [e for e in night if not expected_mcp(ctx, e)]
            if night:
                srcs = sorted({e['ip'] for e in night if e['ip']})
                alerts.append(dev_alert('night:mcp:%s' % night_id(ctx, night[0]['ts']), 'night', '🌙 שימוש ב-MCP בלילה',
                                        ' | '.join(ip_labels(ctx, srcs, net, limit=2)) or UNKNOWN,
                                        'mcp.chia.so ×%d · %s' % (len(night), span(ctx, night[0]['ts'], night[-1]['ts'])),
                                        'בשעות הלילה %s–%s; אם זה לא אתה — החלף את MCP_SECRET' % tuple(ctx.cfg['night']),
                                        ['m', 'd'], dev, hours=7))
            if len(bad) >= 20:
                srcs = sorted({e['ip'] for e in bad if e['ip']})
                alerts.append(dev_alert('mcpbad', 'spike', '🚨 ניסיונות ל-MCP עם סוד שגוי',
                                        ' | '.join(ip_labels(ctx, srcs, net, limit=2)) or UNKNOWN,
                                        'mcp.chia.so ×%d · %s' % (len(bad), span(ctx, first, last)),
                                        'מישהו מנחש את כתובת ה-MCP', ['m', 'd'], dev, hours=6))
            continue
        night = [e for e in evs if in_night(ctx, e['ts'])]
        nid = night_id(ctx, night[0]['ts']) if night else ''
        acts = ['t', 'm', 'b', 'd'] if e0['via'] != 'tunnel' else ['t', 'm', 'd']
        what = '%s · %s' % (summarize_services(ctx, evs), span(ctx, first, last))
        night_why = 'בשעות הלילה %s–%s' % tuple(ctx.cfg['night'])
        if not entry or kind == 'candidate':
            dev['hostname'] = hostname_of(ctx, dev['ip'], net.gateways) if dev['ip'] else ''
            svc = top_service(ctx, evs)
            if e0['via'] == 'tunnel':
                head, why = '🔴 זהות לא מוכרת נכנסה ל-%s' % svc, 'זהות Cloudflare Access שלא ברשימה'
            elif dev['ip'] and not is_private(dev['ip']):
                head, why = '🔴 גישה מהאינטרנט ל-%s' % svc, 'כתובת מבחוץ, לא מהרשת הביתית'
            elif kind == 'candidate':
                head, why = '🟠 מכשיר לא מאושר ניגש ל-%s' % svc, 'מועמד שעוד לא אושר'
            else:
                head, why = '🔴 מכשיר לא מוכר ניגש ל-%s' % svc, 'מכשיר חדש, לא ברשימת המוכרים'
            if night:
                why += ' · ' + night_why
            alerts.append(dev_alert('unknown:%s' % k, 'unknown', head, describe_device(ctx, dev, net), what, why, acts, dev))
        elif night:
            alerts.append(dev_alert('night:%s:%s' % (k, nid), 'night',
                                    '🌙 %s ניגש ל-%s בלילה' % (entry.get('name') or 'מכשיר מוכר', top_service(ctx, night)),
                                    describe_device(ctx, dev, net),
                                    '%s · %s' % (summarize_services(ctx, night), span(ctx, night[0]['ts'], night[-1]['ts'])),
                                    night_why, acts, dict(dev, night=nid), hours=7))
    return by_dev


def analyze_logins(ctx, net, logins, seen, alerts, first_run):
    new = [l for l in logins if l['key'] not in seen]
    for l in logins:
        seen[l['key']] = ctx.now()
    if first_run:
        return []
    events = []
    for l in new:
        ip, mac = resolve_login_host(l['host'], net)
        if net.is_self(ip, mac):
            continue
        entry, kind = device_entry(ctx.cfg, ip, mac)
        k = device_key(ip, mac)
        dev = {'key': k, 'ip': ip, 'mac': mac, 'ips': [ip] if ip else [], 'ssh': True}
        if entry:
            dev['label'] = ('מועמד: ' if kind == 'candidate' else '') + entry.get('name', '')
        events.append({'ts': ctx.now(), 'ip': ip, 'mac': mac, 'port': 22, 'via': 'ssh-login', 'user': l['user']})
        if kind == 'baseline' and entry.get('ssh'):
            continue
        dev['hostname'] = hostname_of(ctx, ip, net.gateways)
        alerts.append(dev_alert('sshlogin:%s' % k, 'sshlogin', '🔑 כניסת SSH למשתמש %s' % l['user'],
                                describe_device(ctx, dev, net), 'SSH 22 · %s · %s' % (l['tty'], hhmm(ctx, ctx.now())),
                                'SSH לא מה-MacBook', ['t', 'm', 'b', 'd'], dev))
    return events


def analyze_counts(ctx, counts_hist, ssh_conns, sudo_n, logins_new, syn22, alerts, trusted_ssh=0):
    now = ctx.now()
    counts_hist.append([now, ssh_conns, sudo_n, logins_new, trusted_ssh])
    counts_hist[:] = [c for c in counts_hist if now - c[0] < 15 * 60 + 30]
    ssh15 = sum(c[1] for c in counts_hist)
    sudo15 = sum(c[2] for c in counts_hist)
    logins15 = sum(c[3] for c in counts_hist)
    trusted15 = sum(c[4] if len(c) > 4 else 0 for c in counts_hist)
    fails = ssh15 - logins15 - trusted15
    if fails >= ctx.cfg['ssh_fail_threshold']:
        top = ', '.join('%s ×%d' % (ip_label(ctx, k) if norm_ip(k) == k else k, v)
                        for k, v in sorted(syn22.items(), key=lambda x: -x[1])[:3])
        alerts.append(Alert('sshfail', 'spike', fmt_alert('🚨 גל ניסיונות SSH', top, 'SSH 22 ×%d ב-15 דק׳ · %s' % (fails, hhmm(ctx, now)),
                                                         'חיבורים בלי כניסה (≥%d)' % ctx.cfg['ssh_fail_threshold']),
                            ['m', 'd'], {'key': 'sshfail'}, hours=1))
    for k, n in syn22.items():
        if n >= ctx.cfg['ssh_syn_threshold']:
            who = ip_label(ctx, k) if norm_ip(k) == k else k + (' (%s)' % mac_vendor(ctx, k) if mac_vendor(ctx, k) else '')
            alerts.append(Alert('sshsyn:%s' % k, 'spike', fmt_alert('🚨 הרבה חיבורי SSH ממכשיר אחד', who,
                                                                    'SSH 22 ×%d · %s' % (n, hhmm(ctx, now)),
                                                                    'מעל %d בריצה אחת' % ctx.cfg['ssh_syn_threshold']),
                                ['m', 'b', 'd'], {'key': k, 'ip': '' if norm_mac(k) == k else k,
                                                  'mac': k if norm_mac(k) == k else '', 'ips': []}, hours=1,
                                why='מעל %d בריצה אחת' % ctx.cfg['ssh_syn_threshold']))
    if sudo15 >= ctx.cfg['sudo_threshold']:
        alerts.append(Alert('sudo', 'spike', fmt_alert('🚨 הרבה הרצות sudo', '', 'sudo ×%d ב-15 דק׳ · %s' % (sudo15, hhmm(ctx, now)),
                                                      'מעל הרגיל (≥%d); בלי root לא רואים אם הצליחו' % ctx.cfg['sudo_threshold']),
                            ['m', 'd'], {'key': 'sudo'}, hours=1))


def analyze_volume(ctx, by_dev, vol, alerts, net):
    """Per-device request/connection count per 10 min vs its own history (7 days)."""
    now = ctx.now()
    bucket = int(now // 600)
    for k, evs in by_dev.items():
        n = sum(e.get('n', 1) for e in evs)
        h = vol.setdefault(k, {'b': {}})
        h['b'][str(bucket)] = h['b'].get(str(bucket), 0) + n
    for k, h in list(vol.items()):
        h['b'] = {b: n for b, n in h['b'].items() if bucket - int(b) < 7 * 144}
        if not h['b']:
            del vol[k]
            continue
        cur = h['b'].get(str(bucket), 0)
        hist = sorted(n for b, n in h['b'].items() if int(b) != bucket)
        if cur < ctx.cfg['spike_min'] or k not in by_dev:
            continue
        if len(hist) >= 12:
            p95 = hist[int(len(hist) * 0.95) - 1] if len(hist) > 1 else hist[0]
            limit = max(ctx.cfg['spike_min'], ctx.cfg['spike_factor'] * p95)
        else:
            limit = ctx.cfg['spike_min'] * 2
        if cur > limit:
            e0 = by_dev[k][-1]
            dev = {'key': k, 'ip': e0.get('ip', ''), 'mac': e0.get('mac', ''), 'email': e0.get('email', ''),
                   'ips': sorted({e['ip'] for e in by_dev[k] if e.get('ip')})}
            entry, kind = device_entry(ctx.cfg, dev['ip'], dev['mac'], dev['email'])
            if entry:
                dev['label'] = entry.get('name', '')
            normal = int(limit / ctx.cfg['spike_factor']) if len(hist) >= 12 else 0
            why = ('עומס ×%d מהרגיל (עד ~%d ב-10 דק׳)' % (round(cur / normal), normal)) if normal else 'עומס חריג, עוד אין היסטוריה'
            alerts.append(dev_alert('volume:%s' % k, 'spike', '📈 עומס חריג מ-%s' % (dev.get('label') or dev['ip'] or 'מכשיר אחד'),
                                    describe_device(ctx, dev, net),
                                    '%s · %d ב-10 דק׳ · %s' % (summarize_services(ctx, by_dev[k]), cur, hhmm(ctx, now)),
                                    why, ['m', 'b', 'd'], dev))


def own_root_plist(p):
    if os.path.basename(p) != 'so.chia.secmon.root.plist' or not p.startswith('/Library/LaunchDaemons/'):
        return False
    try:
        st = os.stat(p)
        with open(p) as f:
            return st.st_uid == 0 and '<string>/usr/local/sbin/secmon-root</string>' in f.read()
    except OSError:
        return False


def analyze_changes(ctx, snap, alerts, net, listeners, launch, sshf, creds):
    """Ports, launch items, SSH files, credential permissions vs the accepted baseline."""
    if 'ports' not in snap:
        snap.update({'ports': listeners, 'launch': launch, 'ssh': sshf, 'creds': creds})
        return
    ignore_ports = {str(p) for p in ctx.cfg['ignore_ports']}
    for k, proc in listeners.items():
        port = k.rsplit(':', 1)[1]
        if k in snap['ports'] or port in ignore_ports:
            continue
        if proc and any(proc.startswith(p) for p in ctx.cfg['ignore_listen_procs']) and int(port) >= 49152:
            continue
        alerts.append(Alert('port:%s' % k, 'change', fmt_alert('🆕 פורט חדש פתוח לרשת', '', k + ((' · תהליך: %s' % proc) if proc else ' · תהליך של root (לא ידוע בלי sudo)'),
                      'שירות חדש מאזין לא רק על localhost'), ['a', 'd'],
            {'key': 'port:' + k, 'section': 'ports', 'item': k, 'value': proc}, hours=ctx.cfg['change_realert_hours']))
    for section, cur, title in (('launch', launch, 'LaunchAgent/Daemon'), ('ssh', sshf, 'הגדרות SSH')):
        old = snap.get(section, {})
        for p, h in cur.items():
            if old.get(p) == h:
                continue
            if section == 'launch' and own_root_plist(p):
                old[p] = h  # the monitor's own root helper (install-root.sh)
                continue
            what = 'חדש' if p not in old else 'השתנה'
            why = 'מפתחות SSH השתנו — המפתחות ב"פרטים"' if 'authorized_keys' in p else (
                'משהו חדש יופעל אוטומטית — ודא שאתה התקנת' if section == 'launch' else 'הגדרות SSH השתנו')
            alerts.append(Alert('%s:%s:%s' % (section, p, h), 'change', fmt_alert('🆕 %s %s' % (title, what), '', p, why), ['a', 'd'],
                                {'key': '%s:%s' % (section, p), 'section': section, 'item': p, 'value': h},
                                hours=ctx.cfg['change_realert_hours']))
        for p in list(old):
            if p not in cur:
                del old[p]  # removed: not a threat by itself, accept silently
        snap[section] = old
    old = snap.get('creds', {})
    for p, mode in creds.items():
        readable = mode & 0o044
        was = old.get(p)
        if readable and (was is None or not (was & 0o044)):
            alerts.append(Alert('cred:%s:%o' % (p, mode), 'change', '🔓 קובץ סודות נהיה קריא לאחרים (%s)\n%s\nתיקון: chmod %s "%s"' % (
                stat.filemode(mode | (stat.S_IFDIR if os.path.isdir(p) else stat.S_IFREG)), p,
                '700' if os.path.isdir(p) else '600', p), ['a', 'd'],
                {'key': 'cred:' + p, 'section': 'creds', 'item': p, 'value': mode}, hours=ctx.cfg['change_realert_hours']))
        elif not readable and was is not None and was != mode:
            snap['creds'][p] = mode  # tightened: accept silently
        elif was is None and not readable:
            snap['creds'][p] = mode


# ---------------------------------------------------------------- telegram

def tg_creds(ctx):
    env = {}
    try:
        with open(expand(ctx.cfg['env_file'])) as f:
            for line in f:
                m = re.match(r'^\s*(?:export\s+)?([A-Z_]+)\s*=\s*(.*)$', line)
                if m:
                    env[m.group(1)] = m.group(2).strip().strip('"').strip("'")
    except OSError:
        pass
    return env.get('TELEGRAM_BOT_TOKEN', ''), env.get('TELEGRAM_CHAT_ID', '')


def tg_call(ctx, method, payload):
    if ctx.fake is not None or os.environ.get('SECMON_DRY'):
        ctx.sent.append((method, payload))
        if os.environ.get('SECMON_DRY'):
            print('[dry] %s: %s' % (method, payload.get('text', '')))
        return {'ok': True, 'result': {'message_id': len(ctx.sent)}}
    token, _ = tg_creds(ctx)
    if not token:
        ctx.log('telegram: no bot token')
        return None
    req = urllib.request.Request('https://api.telegram.org/bot%s/%s' % (token, method),
                                 data=json.dumps(payload).encode(), headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return json.loads(r.read().decode())
    except Exception as e:  # noqa: BLE001
        ctx.log('telegram %s failed: %s' % (method, str(e)[:200]))
        return None


def keyboard(tokens_and_actions):
    rows, row = [], []
    for act, tok in tokens_and_actions:
        row.append({'text': ACTION_LABELS[act], 'callback_data': 'sm:%s:%s' % (act, tok)})
        if len(row) == 2:
            rows.append(row)
            row = []
    if row:
        rows.append(row)
    return {'inline_keyboard': rows}


def send_alert(ctx, alert, test=False):
    tokens = ctx.get('tokens.json', {})
    tok = secrets.token_hex(6)
    text = ('🧪 בדיקה — ' if test else '') + alert.text
    rec = {'key': alert.key, 'kind': alert.kind, 'target': alert.target, 'created': ctx.now(), 'test': test, 'actions': alert.actions,
           'keys': alert.keys, 'kinds': alert.kinds}
    _, chat = tg_creds(ctx)
    payload = {'chat_id': chat, 'text': text[:4000], 'disable_web_page_preview': True,
               'reply_markup': keyboard([(a, tok) for a in alert.actions])}
    r = tg_call(ctx, 'sendMessage', payload)
    if not r or not r.get('ok'):
        out = ctx.get('outbox.json', [])
        out.append({'alert': {'key': alert.key, 'kind': alert.kind, 'text': alert.text, 'actions': alert.actions,
                              'target': alert.target, 'hours': alert.hours, 'keys': alert.keys, 'kinds': alert.kinds},
                    'test': test, 'ts': ctx.now()})
        ctx.put('outbox.json', out[-50:])
        return False
    rec['msg_id'] = r['result']['message_id']
    tokens[tok] = rec
    cutoff = ctx.now() - 14 * 86400
    ctx.put('tokens.json', {k: v for k, v in tokens.items() if v.get('created', 0) > cutoff})
    ctx.log('alert sent: %s' % alert.key)
    return True


def reply(ctx, text, reply_to=None, markup=None):
    _, chat = tg_creds(ctx)
    p = {'chat_id': chat, 'text': text[:4000], 'disable_web_page_preview': True}
    if reply_to:
        p['reply_to_message_id'] = reply_to
        p['allow_sending_without_reply'] = True
    if markup:
        p['reply_markup'] = markup
    return tg_call(ctx, 'sendMessage', p)


def dispatch(ctx, alerts):
    """Dedupe + mute + pause, then send."""
    sent_map = ctx.get('alerts.json', {'sent': {}, 'muted': {}})
    now = ctx.now()
    paused = ctx.cfg.get('paused_until', 0) > now
    n = 0
    ready = []
    for a in alerts:
        hours = a.hours if a.hours is not None else ctx.cfg['dedupe_hours']
        muted_until = sent_map['muted'].get(a.key) or sent_map['muted'].get(a.target.get('key', '') + '|' + a.kind)
        if muted_until and muted_until > now:
            continue
        last = sent_map['sent'].get(a.key)
        if last and now - last < hours * 3600:
            continue
        if paused:
            continue
        ready.append(a)
    for a in merge_alerts(ready):
        if send_alert(ctx, a):
            for k in a.keys:
                sent_map['sent'][k] = now
            n += 1
    sent_map['sent'] = {k: v for k, v in sent_map['sent'].items() if now - v < 8 * 86400}
    sent_map['muted'] = {k: v for k, v in sent_map['muted'].items() if v > now}
    ctx.put('alerts.json', sent_map)
    return n


def flush_outbox(ctx):
    out = ctx.get('outbox.json', [])
    if not out:
        return
    ctx.put('outbox.json', [])
    for item in out:
        if ctx.now() - item['ts'] > 86400:
            continue
        a = item['alert']
        send_alert(ctx, Alert(a['key'], a['kind'], a['text'] + '\n(נשלח באיחור: %s)' % ctx.fmt_time(item['ts']), a['actions'],
                              a['target'], a.get('hours'), keys=a.get('keys'), kinds=a.get('kinds')), test=item.get('test', False))


# ---------------------------------------------------------------- check run

def record_events(ctx, events):
    path = ctx.sp('events.jsonl')
    agg = {}
    for e in events:
        k = (e.get('mac') or e.get('ip') or e.get('email', ''), e.get('ip', ''), e['port'], e['via'])
        a = agg.get(k)
        if a:
            a['n'] += e.get('n', 1)
            a['last'] = max(a['last'], e['ts'])
        else:
            agg[k] = {'ts': e['ts'], 'last': e['ts'], 'mac': e.get('mac', ''), 'ip': e.get('ip', ''), 'port': e['port'],
                      'via': e['via'], 'n': e.get('n', 1), 'email': e.get('email', ''),
                      'sample': ('%s %s %s' % (e.get('method', ''), e.get('uri', ''), e.get('status', ''))).strip() or e.get('user', '')}
    if not agg:
        return
    with open(path, 'a') as f:
        for a in agg.values():
            f.write(json.dumps(a, ensure_ascii=False) + '\n')
    try:
        if os.path.getsize(path) > 3_000_000:
            cutoff = ctx.now() - 3 * 86400
            with open(path) as f:
                keep = [l for l in f if json.loads(l).get('last', 0) > cutoff]
            atomic_write(path, ''.join(keep[-20000:]))
    except (OSError, ValueError):
        pass


def watched_ports(ctx, listeners):
    ports = {int(p) for p in ctx.cfg['watched_ports']}
    ignore = set(ctx.cfg['ignore_ports'])
    for k, proc in listeners.items():
        p = int(k.rsplit(':', 1)[1])
        if p in ignore or (p >= 49152 and proc and any(proc.startswith(x) for x in ctx.cfg['ignore_listen_procs'])):
            continue
        ports.add(p)
    return ports


def heartbeat(ctx, extra=None):
    os.makedirs(ctx.shared, exist_ok=True)
    data = {'ts': int(ctx.now()), 'paused': ctx.cfg.get('paused_until', 0) > ctx.now(), 'pausedUntil': ctx.cfg.get('paused_until', 0),
            'disabled': False, 'version': VERSION}
    if extra:
        data.update(extra)
    atomic_write(os.path.join(ctx.shared, 'heartbeat.json'), json.dumps(data), mode=0o644)
    atomic_write(ctx.sp('check.hb'), str(int(ctx.now())))


def check(ctx, init=False):
    now = ctx.now()
    ctx._lookup_budget = None
    last = ctx.get('last.json', {})
    first_run = init or not last
    net = Net(ctx)
    alerts = []
    offsets = ctx.get('offsets.json', {})

    lsof_listen = ctx.sh('lsof_listen', ['lsof', '-nP', '-iTCP', '-sTCP:LISTEN'])
    listeners = parse_listeners(ctx.sh('netstat', ['netstat', '-anv', '-p', 'tcp']), lsof_listen)
    ports = watched_ports(ctx, listeners)

    events = []
    for line in read_new_lines(ctx, os.path.join(ctx.root_dir, 'syn.log'), offsets, 'syn'):
        e = parse_syn_line(line)
        if e and e['port'] in ports:
            events.append(e)
    for line in read_new_lines(ctx, expand(ctx.cfg['nginx_log']), offsets, 'nginx'):
        e = parse_nginx_line(line)
        if e and (e['via'] == 'tunnel' or not net.is_self(e['ip'])):
            events.append(e)
    since = last.get('ts', now - 360)
    if not first_run:
        events += mcp_events(ctx, since - 5)
        root_live = root_installed(ctx)
        conn = [] if root_live else lsof_events(ctx, net, ports)
        # with the root helper, live connections only add what its SYN log can't have seen (older connections)
        seen = {(e.get('ip'), e['port']) for e in events}
        if not root_live:
            events += [e for e in conn if (e['ip'], e['port']) not in seen]

    logins_seen = ctx.get('logins.json', {})
    logins = parse_logins(ctx.sh('who', ['who']), ctx.sh('last', ['last', '-30']))
    login_events = analyze_logins(ctx, net, logins, logins_seen, alerts, first_run)
    logins_seen = {k: v for k, v in logins_seen.items() if now - v < 90 * 86400}
    ctx.put('logins.json', logins_seen)

    # SSH / sudo counts from the unified log since the last run
    start = datetime.datetime.fromtimestamp(max(since, now - 1800)).strftime('%Y-%m-%d %H:%M:%S')
    lg = '' if first_run else ctx.sh('logshow', ['log', 'show', '--style', 'compact', '--start', start, '--predicate',
                                                 'process == "sshd-session" OR (process == "sudo" AND eventMessage == "Reading config")'], timeout=60)
    ssh_conns, sudo_n = log_counts(lg)
    syn22, trusted_ssh = {}, 0
    for e in events:
        if e['port'] == 22 and e['via'] == 'syn':
            mac = e['mac'] or net.mac_of(e['ip'])
            entry, kind = device_entry(ctx.cfg, e['ip'], mac)
            if kind == 'baseline' and entry.get('ssh'):
                trusted_ssh += 1
                continue
            k = device_key(e['ip'], mac)
            syn22[k] = syn22.get(k, 0) + 1
    hist = ctx.get('counts.json', [])
    if not first_run:
        analyze_counts(ctx, hist, ssh_conns, sudo_n, len(login_events), syn22, alerts, trusted_ssh)
    ctx.put('counts.json', hist)

    by_dev = {}
    if not first_run:
        by_dev = analyze_access(ctx, net, events, alerts)
        vol = ctx.get('volume.json', {})
        analyze_volume(ctx, by_dev, vol, alerts, net)
        ctx.put('volume.json', vol)
        record_events(ctx, events + login_events)

    snap = ctx.get('snapshot.json', {})
    analyze_changes(ctx, snap, alerts, net, listeners, snapshot_files(ctx.cfg), snapshot_ssh(ctx.cfg), snapshot_creds(ctx.cfg))
    ctx.put('snapshot.json', snap)

    # the monitor's own parts
    if not first_run:
        rhb = os.path.join(ctx.root_dir, 'heartbeat')
        if os.path.exists(rhb):
            age = now - os.path.getmtime(rhb)
            if age > 15 * 60:
                alerts.append(Alert('roothb', 'self', '⚠️ רכיב ה-root של הניטור (tcpdump/pf) לא רץ כבר %d דקות.\n'
                                                     'בדוק: sudo launchctl print system/so.chia.secmon.root' % (age // 60),
                                    ['m'], {'key': 'roothb'}, hours=24))
        ahb = ctx.sp('actions.hb')
        if os.path.exists(ahb) and now - os.path.getmtime(ahb) > 10 * 60:
            alerts.append(Alert('actionshb', 'self', '⚠️ מטפל הכפתורים של הניטור (so.chia.secmon.actions) לא רץ — הכפתורים לא יגיבו.',
                                ['m'], {'key': 'actionshb'}, hours=24))

    if not first_run:
        flush_outbox(ctx)
    n = 0 if first_run else dispatch(ctx, alerts)
    ctx.put('offsets.json', offsets)
    ctx.put('last.json', {'ts': now, 'events': len(events), 'alerts': n, 'candidates': len(alerts)})
    trim_nginx_log(ctx)
    save_ipinfo(ctx)
    heartbeat(ctx)
    return alerts


def trim_nginx_log(ctx):
    p = expand(ctx.cfg['nginx_log'])
    try:
        if os.path.getsize(p) > 20_000_000:
            os.replace(p, p + '.1')  # nginx keeps writing to .1 until reopened: signal it
            ctx.sh('nginx_reopen', ['/opt/homebrew/bin/nginx', '-s', 'reopen'])
    except OSError:
        pass


# ---------------------------------------------------------------- actions (button presses)

def sign_key(bot_token):
    return hashlib.sha256(('secmon:' + bot_token).encode()).digest()


def verify(ctx, item):
    token, _ = tg_creds(ctx)
    if not token:
        return False
    msg = '%s|%s|%s|%s' % (item.get('ts'), item.get('kind'), item.get('act'), item.get('tok', ''))
    good = hmac.new(sign_key(token), msg.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(good, str(item.get('sig', ''))):
        return False
    try:
        return abs(ctx.now() - float(item['ts']) / 1000) < 600
    except (TypeError, ValueError, KeyError):
        return False


def protected_reason(ctx, net, dev):
    ips = set(dev.get('ips') or []) | ({dev['ip']} if dev.get('ip') else set())
    mac = dev.get('mac', '')
    if mac and mac in net.self_macs or ips & net.self_ips:
        return 'זה ה-Mac mini עצמו'
    if (mac and mac in net.gateway_macs) or ips & net.gateways:
        return 'זה הראוטר (gateway) — חסימה תנתק את האינטרנט'
    for ip in ips or {''}:
        entry, kind = device_entry(ctx.cfg, ip, mac)
        if entry:
            return '%s ברשימת המכשירים המוכרים (%s)' % ('מועמד' if kind == 'candidate' else 'מכשיר', entry.get('name', ''))
    return ''


def root_request(ctx, op, ip, hours=24, force=False, wait=12):
    rid = secrets.token_hex(8)
    tmp = os.path.join(ctx.spool, '.%s.tmp' % rid)
    with open(tmp, 'w') as f:
        f.write('%s %s %d %d %s\n' % (op, ip, hours, 1 if force else 0, rid))
    os.chmod(tmp, 0o600)
    os.replace(tmp, os.path.join(ctx.spool, '%s.req' % rid))
    res = os.path.join(ctx.root_dir, 'results', rid)
    for _ in range(wait * 2):
        if os.path.exists(res):
            with open(res) as f:
                return f.read().strip()
        time.sleep(0.5)
    return 'timeout'


def root_installed(ctx):
    hb = os.path.join(ctx.root_dir, 'heartbeat')
    return os.path.exists(hb) and ctx.now() - os.path.getmtime(hb) < 15 * 60


def block_log(ctx, entry):
    with open(ctx.sp('blocks.jsonl'), 'a') as f:
        f.write(json.dumps(dict(entry, ts=ctx.now()), ensure_ascii=False) + '\n')


def device_ips_for_block(ctx, net, dev):
    ips = set(dev.get('ips') or [])
    if dev.get('ip'):
        ips.add(dev['ip'])
    if dev.get('mac'):
        ips |= set(net.ips_of(dev['mac']))
    return sorted(i for i in ips if norm_ip(i))


def do_block(ctx, net, dev, rec, force):
    ips = device_ips_for_block(ctx, net, dev)
    if not ips:
        return 'אין כתובת IP לחסום.'
    hours = ctx.cfg['block_hours']
    if rec.get('test'):
        block_log(ctx, {'op': 'block', 'test': True, 'device': dev, 'ips': ips})
        return '(בדיקה) הייתי חוסם %s ל-%d שעות ומנתק SSH. בפועל לא נחסם כלום.' % (', '.join(ips), hours)
    if not root_installed(ctx):
        return ('אי אפשר לחסום: רכיב ה-root לא מותקן/לא רץ.\nהרץ פעם אחת במק:\nsudo ~/.secmon/root/install-root.sh')
    results = []
    for ip in ips:
        results.append('%s: %s' % (ip, root_request(ctx, 'block', ip, hours, force)))
    blocks = ctx.get('blocks.json', {})
    blocks[dev['key']] = {'ips': ips, 'until': ctx.now() + hours * 3600, 'device': dev}
    ctx.put('blocks.json', blocks)
    block_log(ctx, {'op': 'block', 'device': dev, 'ips': ips, 'force': force, 'results': results})
    return '⛔ נחסם ל-%d שעות (pf):\n%s' % (hours, '\n'.join(results))


def do_unblock(ctx, dev, rec):
    blocks = ctx.get('blocks.json', {})
    b = blocks.pop(dev['key'], None)
    ips = b['ips'] if b else ([dev['ip']] if dev.get('ip') else [])
    if rec.get('test'):
        return '(בדיקה) הייתי מבטל חסימה של %s.' % ', '.join(ips)
    if not ips:
        return 'לא מצאתי חסימה למכשיר הזה.'
    results = ['%s: %s' % (ip, root_request(ctx, 'unblock', ip)) for ip in ips]
    ctx.put('blocks.json', blocks)
    block_log(ctx, {'op': 'unblock', 'device': dev, 'ips': ips, 'results': results})
    return '🔓 החסימה בוטלה:\n' + '\n'.join(results)


def trust_device(ctx, dev, rec):
    if rec.get('test'):
        return '(בדיקה) הייתי מוסיף את %s לרשימת המכשירים המוכרים.' % (dev.get('mac') or dev.get('ip'))
    if dev.get('email'):
        ctx.cfg['allowed_access_emails'] = sorted(set(ctx.cfg['allowed_access_emails']) | {dev['email']})
        ctx.save_config()
        return '✅ %s נוסף לזהויות המוכרות של Cloudflare Access.' % dev['email']
    entry, kind = device_entry(ctx.cfg, dev.get('ip'), dev.get('mac'))
    if kind == 'candidate':
        ctx.cfg['candidates'] = [c for c in ctx.cfg['candidates'] if c is not entry]
        entry = dict(entry)
        entry.pop('note', None)
    elif kind == 'baseline':
        if 'sshlogin' in (rec.get('kinds') or [rec['kind']]) and not entry.get('ssh'):
            entry['ssh'] = True
            ctx.save_config()
            return '✅ %s מורשה עכשיו גם ל-SSH.' % entry.get('name')
        return 'המכשיר כבר ברשימה (%s).' % entry.get('name')
    else:
        entry = {'name': dev.get('hostname') or ('מכשיר %s' % (dev.get('ip') or dev.get('mac'))), 'macs': [], 'ips': []}
    if dev.get('mac') and dev['mac'] not in entry.setdefault('macs', []):
        entry['macs'].append(dev['mac'])
    if not dev.get('mac') and dev.get('ip') and '.' in dev['ip'] and dev['ip'] not in entry.setdefault('ips', []):
        entry['ips'].append(dev['ip'])
    if 'sshlogin' in (rec.get('kinds') or [rec['kind']]):
        entry['ssh'] = True
    entry['added'] = datetime.date.today().isoformat()
    ctx.cfg['baseline'].append(entry)
    ctx.save_config()
    return '✅ נוסף לרשימת המכשירים המוכרים: %s%s' % (entry['name'], ' (מורשה SSH)' if entry.get('ssh') else '')


def accept_change(ctx, t, rec):
    if rec.get('test'):
        return '(בדיקה) הייתי מאשר את השינוי.'
    snap = ctx.get('snapshot.json', {})
    sec = snap.setdefault(t['section'], {})
    if t['value'] is None:
        sec.pop(t['item'], None)
    else:
        sec[t['item']] = t['value']
    ctx.put('snapshot.json', snap)
    return '✅ אושר ונשמר כמצב התקין.'


def details_text(ctx, net, rec):
    t = rec.get('target', {})
    lines = []
    if t.get('section'):
        p = t.get('item', '')
        if t['section'] in ('launch', 'ssh') and os.path.isfile(p):
            try:
                with open(p, errors='replace') as f:
                    body = f.read(2500)
                if 'authorized_keys' in p:
                    body = '\n'.join(key_fingerprints(p, ctx))
                lines.append('%s:\n%s' % (p, re.sub(r'(--token\s+|token[=:]\s*)\S+', r'\1<hidden>', body)))
            except OSError:
                lines.append('לא ניתן לקרוא את %s' % p)
        elif t['section'] == 'ports':
            out = ctx.sh('lsof_listen', ['lsof', '-nP', '-iTCP:%s' % p.rsplit(':', 1)[1], '-sTCP:LISTEN'])
            lines.append(out.strip() or 'לא נמצא תהליך משתמש (כנראה root).')
        elif t['section'] == 'creds':
            lines.append(ctx.sh('ls', ['ls', '-la', p]).strip())
        return '\n'.join(lines) or 'אין פרטים.'
    key = t.get('key', '')
    ips = set(t.get('ips') or []) | ({t['ip']} if t.get('ip') else set())
    mac = t.get('mac', '')
    ev = []
    try:
        with open(ctx.sp('events.jsonl')) as f:
            for l in f:
                e = json.loads(l)
                if (mac and e.get('mac') == mac) or (e.get('ip') in ips) or (t.get('email') and e.get('email') == t['email']):
                    ev.append(e)
    except (OSError, ValueError):
        pass
    for e in ev[-15:]:
        lines.append('%s %s %s:%s ×%d %s' % (ctx.fmt_time(e['ts']), e['via'], e.get('ip', ''), e['port'], e['n'], e.get('sample', '')[:60]))
    who_ips = sorted(ips | {e.get('ip') for e in ev if e.get('ip')})
    if who_ips:
        lines.append('— מי זה:')
        lines += ip_labels(ctx, who_ips, net, limit=8)
    if key in ('sshfail', 'sudo'):
        out = ctx.sh('logshow', ['log', 'show', '--style', 'compact', '--last', '20m', '--predicate',
                                 'process == "sshd-session" OR process == "sudo"'], timeout=60)
        lines += [l[:150] for l in out.splitlines() if 'libinfo' not in l][-15:]
    # raw lines from the SYN log / nginx log
    for path in (os.path.join(ctx.root_dir, 'syn.log'), expand(ctx.cfg['nginx_log'])):
        try:
            with open(path, 'rb') as f:
                f.seek(max(0, os.path.getsize(path) - 400_000))
                tail = f.read().decode('utf-8', 'replace').splitlines()
            hits = [l for l in tail if (mac and mac in l.lower()) or any(i and (' %s.' % i in l or '\t%s\t' % i in l) for i in ips)]
            if hits:
                lines.append('— %s:' % os.path.basename(path))
                lines += [l[:180] for l in hits[-8:]]
        except OSError:
            pass
    if mac:
        lines.append('כתובות של ה-MAC עכשיו: %s' % (', '.join(net.ips_of(mac)) or '—'))
    b = ctx.get('blocks.json', {}).get(key)
    if b:
        lines.append('חסום עד %s' % ctx.fmt_time(b['until']))
    return '📄 פרטים (%s)\n%s' % (key, '\n'.join(lines) or 'אין שורות לוג אחרונות.')


def status_text(ctx):
    last = ctx.get('last.json', {})
    paused = ctx.cfg.get('paused_until', 0) > ctx.now()
    blocks = ctx.get('blocks.json', {})
    lines = ['🛡 ניטור אבטחה — %s' % ('⏸ מושהה עד %s' % ctx.fmt_time(ctx.cfg['paused_until']) if paused else 'פעיל'),
             'בדיקה אחרונה: %s' % (ctx.fmt_time(last['ts']) if last.get('ts') else '—'),
             'רכיב root (tcpdump/pf): %s' % ('רץ' if root_installed(ctx) else 'לא מותקן — sudo ~/.secmon/root/install-root.sh'),
             'מכשירים מוכרים: %s' % (', '.join(e.get('name', '?') for e in ctx.cfg['baseline']) or '—')]
    if ctx.cfg['candidates']:
        lines.append('מועמדים (לא מאושרים): %s' % ', '.join(e.get('name', '?') for e in ctx.cfg['candidates']))
    for k, b in blocks.items():
        lines.append('⛔ חסום: %s עד %s' % (', '.join(b['ips']), ctx.fmt_time(b['until'])))
    return '\n'.join(lines)


def handle_item(ctx, item):
    """One button press / command from the inbox. Returns the reply text (also sent)."""
    if item.get('kind') == 'command':
        if item.get('act') == 'status':
            tok = secrets.token_hex(6)
            tokens = ctx.get('tokens.json', {})
            tokens[tok] = {'key': 'status', 'kind': 'status', 'target': {}, 'created': ctx.now(), 'test': False}
            ctx.put('tokens.json', tokens)
            acts = ['r'] if ctx.cfg.get('paused_until', 0) > ctx.now() else ['p']
            reply(ctx, status_text(ctx), markup=keyboard([(a, tok) for a in acts]))
            return 'status'
        return 'unknown command'
    tokens = ctx.get('tokens.json', {})
    rec = tokens.get(item.get('tok', ''))
    act = item.get('act', '')
    if not rec:
        reply(ctx, 'הכפתור הזה כבר לא בתוקף (ישן מ-14 יום או לא מוכר).')
        return 'stale'
    net = Net(ctx)
    t = rec.get('target', {})
    msg_id = rec.get('msg_id')
    sent_map = ctx.get('alerts.json', {'sent': {}, 'muted': {}})
    text = ''
    markup = None
    if act == 'd':
        ctx._lookup_budget = None  # a fresh lookup budget for this press (actions-loop is long-lived)
        text = details_text(ctx, net, rec)
        save_ipinfo(ctx)
    elif act == 'm':
        until = ctx.now() + 24 * 3600
        if rec['kind'] == 'night' and t.get('night'):
            until = ctx.now() + 8 * 3600
        for k in rec.get('keys') or [rec['key']]:
            sent_map['muted'][k] = until
        if t.get('key'):
            for kd in rec.get('kinds') or [rec['kind']]:
                sent_map['muted'][t['key'] + '|' + kd] = until
        text = '🔕 הושתק עד %s.' % ctx.fmt_time(until)
    elif act == 't':
        if rec['kind'] == 'night':
            sent_map['muted']['%s|night' % t.get('key')] = ctx.now() + 8 * 3600
            text = '✅ בסדר — לא אתריע שוב על המכשיר הזה הלילה.'
        else:
            text = trust_device(ctx, t, rec)
            sent_map['muted'][rec['key']] = ctx.now() + 3600
    elif act == 'a':
        text = accept_change(ctx, t, rec)
    elif act in ('b', 'B'):
        reason = protected_reason(ctx, net, t)
        if reason and act == 'b':
            text = '⚠️ %s.\nלחסום בכל זאת?' % reason
            tok = secrets.token_hex(6)
            tokens[tok] = dict(rec, created=ctx.now(), confirm_of=item.get('tok'))
            markup = keyboard([('B', tok), ('x', tok)])
        else:
            text = do_block(ctx, net, t, rec, force=bool(reason))
            if not rec.get('test') and text.startswith('⛔'):
                tok = secrets.token_hex(6)
                tokens[tok] = dict(rec, created=ctx.now())
                markup = keyboard([('u', tok), ('d', tok)])
    elif act == 'u':
        text = do_unblock(ctx, t, rec)
    elif act == 'x':
        text = 'בוטל, לא נחסם כלום.'
    elif act == 'p':
        ctx.cfg['paused_until'] = ctx.now() + 24 * 3600
        ctx.save_config()
        text = '⏸ הניטור מושהה עד %s (בדיקת "המוניטור מת" לא תתריע).' % ctx.fmt_time(ctx.cfg['paused_until'])
    elif act == 'r':
        ctx.cfg['paused_until'] = 0
        ctx.save_config()
        text = '▶️ הניטור פעיל שוב.'
    else:
        text = 'פעולה לא מוכרת.'
    ctx.put('tokens.json', tokens)
    ctx.put('alerts.json', sent_map)
    ctx.log('action %s on %s (%s)%s' % (act, rec.get('key'), t.get('key'), ' TEST' if rec.get('test') else ''))
    reply(ctx, ('🧪 ' if rec.get('test') and not text.startswith('(') else '') + text, reply_to=msg_id, markup=markup)
    return text


class Lock:
    def __init__(self, ctx):
        self.f = open(ctx.sp('lock'), 'w')

    def __enter__(self):
        fcntl.flock(self.f, fcntl.LOCK_EX)
        return self

    def __exit__(self, *a):
        fcntl.flock(self.f, fcntl.LOCK_UN)
        self.f.close()


def process_inbox(ctx):
    inbox = os.path.join(ctx.shared, 'inbox')
    if not os.path.isdir(inbox):
        return 0
    n = 0
    for name in sorted(os.listdir(inbox)):
        p = os.path.join(inbox, name)
        if not name.endswith('.json') or os.path.islink(p):
            continue
        try:
            with open(p) as f:
                item = json.load(f)
        except (OSError, ValueError):
            item = None
        try:
            os.remove(p)
        except OSError:
            pass
        if not isinstance(item, dict):
            continue
        done = ctx.get('done.json', {})
        sig = str(item.get('sig', ''))
        if not verify(ctx, item) or sig in done:
            ctx.log('inbox item rejected (bad/old signature or replay)')
            continue
        done[sig] = ctx.now()
        ctx.put('done.json', {k: v for k, v in done.items() if ctx.now() - v < 3600})
        with Lock(ctx):
            ctx.cfg.update(load_json(ctx.config_path, {}))
            try:
                handle_item(ctx, item)
            except Exception as e:  # noqa: BLE001
                ctx.log('action failed: %r' % e)
                reply(ctx, '⚠️ הפעולה נכשלה: %s' % str(e)[:200])
        n += 1
    return n


def actions_loop(ctx):
    started = time.time()
    last_hb = 0
    while time.time() - started < 6 * 3600:  # launchd restarts it: a fresh process every 6 h
        if time.time() - last_hb > 60:
            atomic_write(ctx.sp('actions.hb'), str(int(time.time())))
            last_hb = time.time()
        try:
            process_inbox(ctx)
        except Exception as e:  # noqa: BLE001
            ctx.log('inbox error: %r' % e)
        time.sleep(2)


# ---------------------------------------------------------------- simulate (test mode)

def simulate(ctx):
    """Real Telegram messages, marked as tests, for fake events. Buttons work but never block/trust for real."""
    fake = {'key': '02:00:00:5e:c0:de', 'ip': '192.168.1.250', 'mac': '02:00:00:5e:c0:de', 'ips': ['192.168.1.250'],
            'hostname': 'fake-device.lan'}
    t = ctx.now()
    who = '192.168.1.250 · fake-device.lan · Espressif Inc. · MAC 02:00:00:5e:c0:de'
    when = hhmm(ctx, t)
    alerts = merge_alerts([
        dev_alert('test:unknown', 'unknown', '🔴 מכשיר לא מוכר ניגש ל-API', who, 'API 3033 ×412, Dozzle 8080 ×3 · %s' % when,
                  'מכשיר חדש, לא ברשימת המוכרים', ['t', 'm', 'b', 'd'], fake),
        dev_alert('test:volume', 'spike', '📈 עומס חריג מ-192.168.1.250', who, 'API 3033 ×412 ב-10 דק׳ · %s' % when,
                  'עומס ×8 מהרגיל (עד ~50 ב-10 דק׳)', ['m', 'b', 'd'], fake),
        dev_alert('test:night', 'night', '🌙 MacBook ניגש ל-dashboard בלילה', 'MacBook · 192.168.1.206',
                  'dashboard (https) 443 ×40 · 03:12', 'בשעות הלילה 01:00–06:00', ['t', 'm', 'b', 'd'],
                  {'key': 'test-night', 'ip': '192.168.1.206', 'ips': ['192.168.1.206'], 'night': 'test'}),
        dev_alert('test:ssh', 'sshlogin', '🔑 כניסת SSH למשתמש ilyalibin',
                  '160.79.104.10 · Anthropic, PBC (AS399358) · ✅ שירות מוכר: Anthropic', 'SSH 22 · ttys009 · %s' % when,
                  'SSH לא מה-MacBook', ['t', 'm', 'b', 'd'], {'key': '160.79.104.10', 'ip': '160.79.104.10', 'ips': [], 'ssh': True}),
        Alert('test:port', 'change', fmt_alert('🆕 פורט חדש פתוח לרשת', '', '*:4444 · תהליך: nc', 'שירות חדש מאזין לא רק על localhost'),
              ['a', 'd'], {'key': 'port:*:4444', 'section': 'ports', 'item': '*:4444', 'value': 'nc'}),
    ])
    for a in alerts:
        send_alert(ctx, a, test=True)
    return alerts


# ---------------------------------------------------------------- CLI

def set_disabled(ctx, disabled):
    p = os.path.join(ctx.shared, 'heartbeat.json')
    hb = load_json(p, {})
    hb.update({'disabled': disabled, 'ts': int(ctx.now())})
    os.makedirs(ctx.shared, exist_ok=True)
    atomic_write(p, json.dumps(hb), mode=0o644)


def launchctl(op, label):
    uid = os.getuid()
    plist = os.path.join(HOME, 'Library/LaunchAgents/%s.plist' % label)
    if op == 'stop':
        subprocess.run(['launchctl', 'bootout', 'gui/%d/%s' % (uid, label)], capture_output=True)
    else:
        subprocess.run(['launchctl', 'bootstrap', 'gui/%d' % uid, plist], capture_output=True)


def main(argv):
    cmd = argv[1] if len(argv) > 1 else 'check'
    ctx = Ctx()
    if cmd == 'check':
        with Lock(ctx):
            check(ctx)
    elif cmd == 'init':
        with Lock(ctx):
            for f in ('last.json', 'snapshot.json', 'offsets.json', 'logins.json'):
                try:
                    os.remove(ctx.sp(f))
                except OSError:
                    pass
            check(ctx, init=True)
        print('baseline taken: %s' % ctx.sp('snapshot.json'))
    elif cmd == 'actions-loop':
        actions_loop(ctx)
    elif cmd == 'status':
        print(status_text(ctx))
    elif cmd == 'pause':
        hours = float(argv[2]) if len(argv) > 2 else 24
        ctx.cfg['paused_until'] = ctx.now() + hours * 3600
        ctx.save_config()
        heartbeat(ctx)
        print('paused until %s' % ctx.fmt_time(ctx.cfg['paused_until']))
    elif cmd == 'resume':
        ctx.cfg['paused_until'] = 0
        ctx.save_config()
        heartbeat(ctx)
        print('resumed')
    elif cmd == 'disable':
        set_disabled(ctx, True)
        for label in ('so.chia.secmon', 'so.chia.secmon.actions'):
            launchctl('stop', label)
        print('disabled (LaunchAgents unloaded; the dead-man check is told not to alert). Enable: secmon.py enable')
    elif cmd == 'enable':
        set_disabled(ctx, False)
        for label in ('so.chia.secmon', 'so.chia.secmon.actions'):
            launchctl('start', label)
        print('enabled')
    elif cmd == 'trust' and len(argv) > 2:
        v = argv[2].lower()
        dev = {'mac': norm_mac(v), 'ip': norm_ip(v) if not norm_mac(v) else ''}
        dev['hostname'] = ' '.join(argv[3:])
        print(trust_device(ctx, dev, {'kind': 'unknown'}))
    elif cmd in ('block', 'unblock') and len(argv) > 2:
        ip = norm_ip(argv[2])
        dev = {'key': ip, 'ip': ip, 'ips': [ip], 'mac': ''}
        net = Net(ctx)
        if cmd == 'block':
            reason = protected_reason(ctx, net, dev)
            if reason and '--force' not in argv:
                print('protected: %s (add --force)' % reason)
                return 1
            print(do_block(ctx, net, dev, {}, force=bool(reason)))
        else:
            print(do_unblock(ctx, dev, {}))
    elif cmd == 'simulate':
        simulate(ctx)
        print('sent 4 test alerts')
    else:
        print(__doc__)
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
