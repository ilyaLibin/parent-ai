import time

from fetch_core import site_for_url, validate_cookies, session_status, classify_error

FUTURE = int(time.time()) + 30 * 86400


def netscape(*lines):
    return '# Netscape HTTP Cookie File\n' + '\n'.join('\t'.join(map(str, l)) for l in lines) + '\n'


IG = netscape(
    ('.instagram.com', 'TRUE', '/', 'TRUE', FUTURE, 'sessionid', 'abc%3A123'),
    ('.instagram.com', 'TRUE', '/', 'TRUE', FUTURE, 'ds_user_id', '4242'),
)
FB = netscape(
    ('.facebook.com', 'TRUE', '/', 'TRUE', FUTURE, 'c_user', '1000'),
    ('.facebook.com', 'TRUE', '/', 'TRUE', FUTURE, 'xs', 'zz'),
)


def test_site_for_url_accepts_allowlisted_hosts():
    assert site_for_url('https://www.instagram.com/reel/ABC/?igsh=x') == 'instagram'
    assert site_for_url('https://fb.watch/xyz/') == 'facebook'
    assert site_for_url('https://m.facebook.com/share/r/1/') == 'facebook'


def test_site_for_url_rejects_lookalikes_and_internal_hosts():
    assert site_for_url('https://evil.com/instagram.com/reel/1') is None
    assert site_for_url('https://instagram.com.evil.com/reel/1') is None
    assert site_for_url('http://localhost:3033') is None
    assert site_for_url('not a url') is None


def test_validate_cookies_accepts_instagram_file():
    assert validate_cookies('instagram', IG) == (True, None)


def test_validate_cookies_rejects_other_site_domain():
    ok, err = validate_cookies('instagram', IG + FB.split('\n', 1)[1])
    assert not ok and 'facebook' in err


def test_validate_cookies_requires_key_cookie():
    ok, err = validate_cookies('instagram', netscape(('.instagram.com', 'TRUE', '/', 'TRUE', FUTURE, 'ds_user_id', '1')))
    assert not ok and 'sessionid' in err


def test_validate_cookies_rejects_garbage():
    ok, err = validate_cookies('instagram', 'hello world')
    assert not ok and err


def test_validate_cookies_facebook_needs_c_user_and_xs():
    assert validate_cookies('facebook', FB) == (True, None)
    ok, err = validate_cookies('facebook', netscape(('.facebook.com', 'TRUE', '/', 'TRUE', FUTURE, 'xs', 'zz')))
    assert not ok and 'c_user' in err


def test_session_status_reads_account_and_expiry():
    s = session_status('instagram', IG, None, saved_at=1700000000)
    assert s == {'connected': True, 'accountId': '4242', 'expiresAt': FUTURE, 'lastResult': None, 'savedAt': 1700000000}


def test_session_status_without_file():
    last = {'at': 1, 'ok': False, 'error': 'login_required'}
    assert session_status('facebook', None, last) == {'connected': False, 'accountId': None, 'expiresAt': None, 'lastResult': last,
                                                      'savedAt': None}


def test_classify_error():
    assert classify_error('ERROR: [Instagram] x: login required to access this') == 'login_required'
    assert classify_error('Rate-limit reached or login required') in ('rate_limited', 'login_required')
    assert classify_error('ERROR: rate-limit reached') == 'rate_limited'
    assert classify_error('Requested content is not available') == 'unavailable'
    assert classify_error('ERROR: Unsupported URL: https://x') == 'unsupported_url'
    assert classify_error('something odd') == 'unavailable'


def test_extract_frames_without_known_duration(tmp_path):
    """Anonymous Instagram metadata has no duration; frames must still be extracted."""
    import subprocess
    from fetch_core import extract_frames
    video = tmp_path / 'video.mp4'
    subprocess.run(['ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=4:size=160x120:rate=10',
                    '-pix_fmt', 'yuv420p', str(video)], check=True)
    assert extract_frames(str(tmp_path), str(video), None) == ['frame1.jpg', 'frame2.jpg', 'frame3.jpg']
    assert (tmp_path / 'frame3.jpg').stat().st_size > 0


def test_ytdlp_never_writes_back_to_the_stored_cookie_file(tmp_path, monkeypatch):
    """yt-dlp saves its cookie jar on close; that must hit a private copy, not /state."""
    import fetch_core
    stored = tmp_path / 'instagram.txt'
    stored.write_text(IG)
    seen = {}

    class FakeYDL:
        def __init__(self, opts):
            seen['cookiefile'] = opts.get('cookiefile')
        def __enter__(self):
            return self
        def __exit__(self, *a):
            # simulate yt-dlp saving its (stale) jar back on close
            open(seen['cookiefile'], 'w').write('# Netscape HTTP Cookie File\n')
        def extract_info(self, url, download):
            return {'id': 'x'}

    import yt_dlp
    monkeypatch.setattr(yt_dlp, 'YoutubeDL', FakeYDL)
    fetch_core._run_ydl('https://www.instagram.com/reel/x/', 'instagram', fetch_core._ydl_opts(str(stored)), False)
    assert seen['cookiefile'] != str(stored)
    assert stored.read_text() == IG
    import os
    assert not os.path.exists(seen['cookiefile'])


def _probe(path, stream, field):
    import subprocess
    return subprocess.run(['ffprobe', '-v', 'error', '-select_streams', stream, '-show_entries', f'stream={field}',
                           '-of', 'csv=p=0', str(path)], capture_output=True, text=True).stdout.strip()


def test_normalize_h264_moves_moov_first(tmp_path):
    import subprocess
    from fetch_core import normalize_video
    video = tmp_path / 'video.mp4'
    subprocess.run(['ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=160x120:rate=10',
                    '-f', 'lavfi', '-i', 'sine=duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
                    '-shortest', str(video)], check=True)
    data = video.read_bytes()
    assert data.find(b'moov') > data.find(b'mdat')  # default: index at the end
    normalize_video(str(video))
    data = video.read_bytes()
    assert 0 < data.find(b'moov') < data.find(b'mdat')
    assert _probe(video, 'v:0', 'codec_name') == 'h264'


def test_normalize_vp9_webm_becomes_h264(tmp_path):
    import subprocess
    from fetch_core import normalize_video
    video = tmp_path / 'video.mp4'
    subprocess.run(['ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=160x120:rate=10',
                    '-c:v', 'libvpx-vp9', '-f', 'webm', str(video)], check=True)
    assert _probe(video, 'v:0', 'codec_name') == 'vp9'
    normalize_video(str(video))
    assert _probe(video, 'v:0', 'codec_name') == 'h264'
    assert _probe(video, 'v:0', 'pix_fmt') == 'yuv420p'
    data = video.read_bytes()
    assert 0 < data.find(b'moov') < data.find(b'mdat')


def test_normalize_failure_keeps_frames_and_drops_video(tmp_path, monkeypatch):
    """If the video can't be made iPhone-playable, still return the frames, without a video."""
    import subprocess
    import fetch_core

    def fake_ydl(url, site, opts, download):
        subprocess.run(['ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=4:size=160x120:rate=10',
                        '-pix_fmt', 'yuv420p', str(tmp_path / 'video.mp4')], check=True)
        return {'duration': 4}

    def broken_normalize(path):
        raise fetch_core.FetchError('unavailable', None, 'normalize failed')

    monkeypatch.setattr(fetch_core, '_run_ydl', fake_ydl)
    monkeypatch.setattr(fetch_core, 'normalize_video', broken_normalize)
    result = fetch_core.fetch_media('https://www.instagram.com/reel/x/', 'instagram', None, str(tmp_path))
    assert result == {'video': None, 'frames': ['frame1.jpg', 'frame2.jpg', 'frame3.jpg']}
    assert not (tmp_path / 'video.mp4').exists()


def test_classify_checkpoint():
    assert classify_error('ERROR: checkpoint required') == 'checkpoint'
    assert classify_error('challenge_required') == 'checkpoint'


def test_classify_login_beats_rate_limit():
    assert classify_error('rate-limit reached or login required') == 'login_required'


def test_frame_times_spacing_and_cap():
    from fetch_core import frame_times, frame_name
    assert frame_times(None) == []
    short = frame_times(6)
    assert short == [0.8, 2.2, 3.8, 5.2]
    long = frame_times(600)
    assert len(long) == 24 and long[0] == 12.5
    assert frame_name(12.5) == 't-12500.jpg'


def test_fetch_for_analysis_frames_and_audio(tmp_path, monkeypatch):
    import subprocess
    import fetch_core
    video = tmp_path / 'source.mp4'
    subprocess.run(['ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=6:size=320x240:rate=10',
                    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-shortest',
                    '-pix_fmt', 'yuv420p', '-c:a', 'aac', str(video)], check=True)

    def fake_ydl(url, site, opts, download):
        (tmp_path / 'video.mp4').write_bytes(video.read_bytes())
        return {'duration': 6}
    monkeypatch.setattr(fetch_core, '_run_ydl', fake_ydl)
    out = fetch_core.fetch_for_analysis('https://www.instagram.com/reel/x/', 'instagram', None, str(tmp_path))
    assert len(out['frames']) == 4
    assert all((tmp_path / f['file']).exists() for f in out['frames'])
    assert out['audio'] == 'audio.mp3' and (tmp_path / 'audio.mp3').exists()


def test_extract_audio_none_without_sound(tmp_path):
    import subprocess
    from fetch_core import extract_audio
    video = tmp_path / 'v.mp4'
    subprocess.run(['ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=160x120:rate=5',
                    '-pix_fmt', 'yuv420p', str(video)], check=True)
    assert extract_audio(str(tmp_path), str(video)) is None
