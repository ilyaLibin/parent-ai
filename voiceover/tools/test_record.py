#!/usr/bin/env python3
"""Tests for record.py with a fake Gemini (hang, empty, runaway audio, 429, good) and a fake whisper. No network.

  python3 -I voiceover/tools/test_record.py      (needs ffmpeg; about a minute)
"""
import base64, http.server, json, math, os, re, shutil, struct, subprocess, sys, tempfile, threading, time, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = tempfile.mkdtemp(prefix="voice-test-")
os.environ.update({
    "VOICE_HOME": os.path.join(TMP, "home"), "GEMINI_KEY_FILE": os.path.join(TMP, "key"),
    "VOICE_HEDGE_MIN": "1.5", "VOICE_HEDGE_MAX": "1.5", "VOICE_GRACE": "2", "VOICE_429_WAIT": "0.2,0.2,0.2",
    "VOICE_WHISPER": os.path.join(TMP, "whisper"), "VOICE_PUBLISH": "0", "VOICE_REPO_URL": os.path.join(TMP, "remote.git"),
})
open(os.environ["GEMINI_KEY_FILE"], "w").write("test-key-not-real\n")
# fake whisper: no words (line breaks then come from the waveform and the share of characters)
open(os.environ["VOICE_WHISPER"], "w").write(
    "#!/usr/bin/env python3\nimport sys, json, os\na = sys.argv\nout = a[a.index('--output_dir') + 1]\n"
    "json.dump({'segments': []}, open(os.path.join(out, os.path.basename(a[1])[:-4] + '.json'), 'w'))\n")
os.chmod(os.environ["VOICE_WHISPER"], 0o755)

sys.path.insert(0, HERE)
import record  # noqa: E402

SR = 24000


def speech(lines, pace=10.0, pause=0.8, first_pause=None):
    """A tone burst per line (as long as its characters at `pace` chars/s), `pause` s of silence between them."""
    pcm = [0] * int(0.3 * SR)
    for k, t in enumerate(lines):
        if k == 1 and first_pause is not None:
            pcm += [0] * int((first_pause - pause) * SR)
        n = int(record.chars(t) / pace * SR)
        pcm += [int(8000 * math.sin(2 * math.pi * 220 * i / SR) * (0.6 + 0.4 * math.sin(i / 900))) for i in range(n)]
        pcm += [0] * int((pause if k < len(lines) - 1 else 0.3) * SR)
    return struct.pack(f"<{len(pcm)}h", *pcm)


class Fake(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self):
        super().__init__(("127.0.0.1", 0), Handler)
        self.behave = lambda first_line, n: "good"
        self.count, self.log, self.lock = {}, [], threading.Lock()
        self.stop = threading.Event()


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        srv = self.server
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.headers["x-goog-api-key"] == "test-key-not-real"
        model = re.search(r"models/([^:]+):", self.path).group(1)
        text = [p for p in body["contents"][0]["parts"] if "text" in p][0]["text"]
        if model == record.CHECK_MODEL:
            n = int(re.search(r"hold these (\d+) lines", text).group(1))
            res = {"items": [{"n": i + 1, "transcript": "x", "issues": []} for i in range(n)], "other": "", "noise": ""}
            if "WRONGWORD" in text:
                res["items"][0]["issues"].append({"type": "wrong_word", "word": "X", "detail": "fake"})
            return self.reply({"candidates": [{"content": {"parts": [{"text": json.dumps(res)}]}}]})
        lines = text.split("#### TRANSCRIPT\n", 1)[1].split("\n")
        with srv.lock:
            n = srv.count[lines[0]] = srv.count.get(lines[0], 0) + 1
            b = srv.behave(lines[0], n)
            srv.log.append((lines[0], n, b))
        if b == "hang":
            srv.stop.wait(30)
            return
        if b == "429":
            return self.reply({"error": {"code": 429, "message": "Resource has been exhausted"}}, 429)
        if b == "500":
            return self.reply({"error": {"code": 500, "message": "internal"}}, 500)
        if b == "empty":
            return self.reply({"candidates": [{"content": {"parts": []}, "finishReason": "OTHER"}]})
        if b == "slow":
            time.sleep(2.5); b = "good"
        if b == "fastpace":  # 12 chars/s unless asked to tell it slower
            pace = 10.0 if "were a little too fast" in text else 12.0
        elif b == "slowpace":  # 7.5 chars/s unless asked to tell it faster
            pace = 10.0 if "were a little too slow" in text else 7.5
        elif b == "fastslowtoo":
            pace = 12.0
        elif b == "pace9":
            pace = 9.0
        else:
            pace = 10.0
        audio = speech(lines * 12 if b == "runaway" else lines, pace=pace, pause=0.2 if b == "fast" else 0.8,
                       first_pause=6.0 if b == "longgap" else None)
        self.reply({"candidates": [{"content": {"parts": [{"inlineData": {
            "mimeType": "audio/L16;codec=pcm;rate=24000", "data": base64.b64encode(audio).decode()}}]}}],
            "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 300}})

    def reply(self, obj, code=200):
        data = json.dumps(obj).encode()
        try:
            self.send_response(code); self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass


def job(name, parts=3, takes=2, extra=""):
    return {"name": name, "takes": takes, "say": "הַבּוֹר = habor", "parts": [
        {"id": f"T{i}", "direction": "calm", "lines": [
            {"id": f"{name}{i}.0", "text": f"שָׁלוֹם {extra}לְכֻלָּם, זֶה חֵלֶק {i}. …"},
            {"id": f"{name}{i}.1", "text": "הָאַחִים רָעוּ אֶת הַצֹּאן רָחוֹק, רָחוֹק מֵהַבַּיִת."}]} for i in range(1, parts + 1)]}


class RecordTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fake = Fake()
        threading.Thread(target=cls.fake.serve_forever, daemon=True).start()
        record.API = f"http://127.0.0.1:{cls.fake.server_address[1]}/v1beta/models/"

    @classmethod
    def tearDownClass(cls):
        cls.fake.stop.set(); cls.fake.shutdown()
        shutil.rmtree(TMP, ignore_errors=True)

    def setUp(self):
        self.fake.behave = lambda first, n: "good"
        self.fake.count.clear(); self.fake.log.clear()

    def run_job(self, j):
        path = os.path.join(TMP, f"{j['name']}.json")
        with open(path, "w") as f:
            json.dump(j, f, ensure_ascii=False)
        code = record.main(["record.py", "run", path])
        return code, record.read_status(j["name"])

    def tts_sends(self, name):
        return [r for r in record.Usage.records() if r.get("ev") == "send" and r["kind"] == "tts" and r["job"] == name]

    def test_good_run_builds_mp3_and_times(self):
        code, st = self.run_job(job("good"))
        self.assertEqual(code, 0)
        self.assertEqual(st["state"], "done")
        self.assertEqual([p["state"] for p in st["parts"]], ["good"] * 3)
        meta = json.load(open(st["files"]["json"]))
        self.assertEqual(sorted(meta["t"]), sorted(f"good{i}.{k}" for i in (1, 2, 3) for k in (0, 1)))
        self.assertTrue(os.path.getsize(st["files"]["mp3"]) > 1000)
        self.assertEqual(set(meta["takes"]), {"T1", "T2", "T3"})
        self.assertEqual(len(meta["takes"]["T1"]["other"]), 1)  # the second take is kept in other/
        self.assertTrue(os.path.exists(os.path.join(st["files"]["dir"], meta["takes"]["T1"]["other"][0])))
        # parts joined with ~0.8 s from the last voice of one to the first of the next
        gap = meta["takes"]["T2"]["start"] - meta["takes"]["T1"]["end"]
        self.assertAlmostEqual(gap, 0.8, delta=0.06)
        self.assertEqual(len(self.tts_sends("good")), 6)
        done = [r for r in record.Usage.records() if r.get("ev") == "done" and r.get("job") == "good" and r["kind"] == "tts"]
        self.assertTrue(all("seconds" in r for r in done))
        self.assertIn("T1: good", record.status_text("good"))

    def test_hang_is_saved_by_a_second_send(self):
        self.fake.behave = lambda first, n: "hang" if ("חֵלֶק 1" in first and n == 1) else "good"
        t0 = time.time()
        code, st = self.run_job(job("hang", parts=1, takes=1))
        self.assertEqual(st["state"], "done")
        self.assertEqual(st["saved_by_hedge"], 1)
        self.assertLess(time.time() - t0, 15)  # did not wait for the hung request (30 s)
        self.assertEqual(len(self.tts_sends("hang")), 2)

    def test_hang_given_up_then_sent_again(self):
        # every first two sends hang: send 1 at 0, hedge at 1.5 s, both given up at 4.5 / 6 s, then send 3 works
        self.fake.behave = lambda first, n: "hang" if n <= 2 else "good"
        code, st = self.run_job(job("giveup", parts=1, takes=1))
        self.assertEqual(st["state"], "done")
        self.assertGreaterEqual(st["hung"], 1)
        self.assertEqual(st["parts"][0]["state"], "good")

    def test_empty_and_runaway_are_thrown_away(self):
        seq = {1: "empty", 2: "runaway", 3: "good"}
        self.fake.behave = lambda first, n: seq.get(n, "good")
        code, st = self.run_job(job("bad", parts=1, takes=1))
        self.assertEqual(st["state"], "done")
        self.assertEqual(st["thrown_away"], 2)
        self.assertEqual(st["parts"][0]["attempts"], 3)
        res = [r.get("result") for r in record.Usage.records() if r.get("ev") == "done" and r.get("job") == "bad" and r["kind"] == "tts"]
        self.assertEqual(res, ["empty", "runaway", "ok"])

    def test_429_stops_the_job_with_a_clear_message(self):
        self.fake.behave = lambda first, n: "429"
        code, st = self.run_job(job("quota", parts=1, takes=1))
        self.assertEqual(st["state"], "stopped")
        self.assertIn("429", st["message"])
        self.assertIn("again later", st["message"])

    def test_429_then_good_goes_on(self):
        self.fake.behave = lambda first, n: "429" if n <= 2 else "good"
        code, st = self.run_job(job("q2", parts=1, takes=1))
        self.assertEqual(st["state"], "done")

    def test_part_that_cannot_be_recorded_is_missing_rest_built(self):
        self.fake.behave = lambda first, n: "500" if "חֵלֶק 2" in first else "good"
        code, st = self.run_job(job("miss", parts=3, takes=1))
        self.assertEqual(st["state"], "done")
        self.assertEqual(st["missing"], ["T2"])
        self.assertEqual([p["state"] for p in st["parts"]], ["good", "failed", "good"])
        meta = json.load(open(st["files"]["json"]))
        self.assertEqual(meta["missing"], ["T2"])
        self.assertEqual(set(meta["takes"]), {"T1", "T3"})
        self.assertIn("missing: T2", record.status_text("miss"))
        # never more than parts x takes x 3 requests
        self.assertLessEqual(len(self.tts_sends("miss")), 3 * 1 * 3)

    def test_short_pause_and_wrong_word_get_more_takes(self):
        self.fake.behave = lambda first, n: "fast" if n <= 2 else "good"
        code, st = self.run_job(job("pause", parts=1, takes=2))
        self.assertEqual(st["parts"][0]["state"], "good")
        self.assertEqual(st["parts"][0]["takes"], 3)
        meta = json.load(open(st["files"]["json"]))
        self.assertEqual(meta["takes"]["T1"]["take"], "T1c")
        code, st = self.run_job(job("wrong", parts=1, takes=1, extra="WRONGWORD "))
        self.assertEqual(st["parts"][0]["state"], "failed")  # every take has the wrong word
        self.assertEqual(len(self.tts_sends("wrong")), 3)  # the job cap (1 x 1 x 3) ends the extra takes
        self.assertNotIn("T1", st.get("missing", []))  # the best flawed take is still used, with a warning
        self.assertIn("warnings", json.load(open(st["files"]["json"]))["takes"]["T1"])

    def test_long_silence_loses_to_a_normal_take(self):
        # T1a has 6 s of silence after its first line (more lively by the old score); T1b is normal
        self.fake.behave = lambda first, n: "longgap" if n == 1 else "good"
        code, st = self.run_job(job("gap1", parts=1, takes=2))
        meta = json.load(open(st["files"]["json"]))
        self.assertEqual(meta["takes"]["T1"]["take"], "T1b")
        self.assertNotIn("warnings", meta["takes"]["T1"])

    def test_long_silence_used_all_the_same_is_shortened(self):
        self.fake.behave = lambda first, n: "longgap"
        code, st = self.run_job(job("gap2", parts=1, takes=1))
        self.assertEqual(len(self.tts_sends("gap2")), 3)  # not good: more takes within the job cap, all with the gap
        meta = json.load(open(st["files"]["json"]))
        tk = meta["takes"]["T1"]
        t0, t1 = meta["t"]["gap21.0"], meta["t"]["gap21.1"]
        self.assertAlmostEqual(t1[0] - t0[1], record.LONG_KEEP, delta=0.05)
        self.assertAlmostEqual(tk["pauses"][0], record.LONG_KEEP, delta=0.05)
        self.assertTrue(any("shortened to 1.5 s" in w for w in tk["warnings"]), tk)
        # the lines themselves are intact: same length as recorded
        rep = json.load(open(os.path.join(record.job_dir("gap2"), "takes", os.listdir(os.path.join(record.job_dir("gap2"), "takes"))[0], tk["take"][-1] + ".json")))
        self.assertAlmostEqual(t1[1] - t1[0], rep["segs"][1][1] - rep["segs"][1][0], delta=0.01)
        self.assertAlmostEqual(meta["dur"], tk["end"] + 0.05, delta=0.15)  # the mp3 is that much shorter
        self.assertIn("long pause", record.status_text("gap2"))

    def test_too_fast_takes_get_one_slower_take(self):
        self.fake.behave = lambda first, n: "fastpace"
        code, st = self.run_job(job("fastp", parts=1, takes=2))
        self.assertEqual(len(self.tts_sends("fastp")), 3)
        tk = json.load(open(st["files"]["json"]))["takes"]["T1"]
        self.assertEqual((tk["take"], tk.get("nudge")), ("T1c", "slower"))
        self.assertAlmostEqual(tk["cps"], 10, delta=0.5)
        self.assertEqual(len(tk["other"]), 2)
        self.assertEqual(st["parts"][0]["state"], "good")
        # only once: a nudged take that is still fast is not followed by another
        self.fake.count.clear()
        self.fake.behave = lambda first, n: "fastpace" if n == 1 else ("fastslowtoo" if n == 2 else "good")
        code, st = self.run_job(job("fastq", parts=1, takes=1))
        self.assertEqual(len(self.tts_sends("fastq")), 2)

    def test_too_slow_takes_get_one_faster_take_and_the_job_pace_counts(self):
        self.fake.behave = lambda first, n: "slowpace"
        code, st = self.run_job(job("slowp", parts=1, takes=2))
        self.assertEqual(len(self.tts_sends("slowp")), 3)
        tk = json.load(open(st["files"]["json"]))["takes"]["T1"]
        self.assertEqual((tk["take"], tk.get("nudge")), ("T1c", "faster"))
        # pace 8: the same 7.5 chars/s takes are fine, nothing more is sent
        self.fake.count.clear()
        j = job("slowok", parts=1, takes=2); j["pace"] = 8
        code, st = self.run_job(j)
        self.assertEqual(len(self.tts_sends("slowok")), 2)

    def test_choice_nearest_the_pace(self):
        # take a at 9 chars/s, take b at 12: within the band of pace 10 together (no nudge); a is nearer
        self.fake.behave = lambda first, n: "pace9" if n == 1 else "fastslowtoo"
        code, st = self.run_job(job("near", parts=1, takes=2))
        self.assertEqual(len(self.tts_sends("near")), 2)
        self.assertEqual(json.load(open(st["files"]["json"]))["takes"]["T1"]["take"], "T1a")
        self.assertEqual(record.rank({"segs": [[0, 1]], "check": {"items": [{}]}, "cps": 11.5, "pauses": []}, 1, 12)[-1] <
                         record.rank({"segs": [[0, 1]], "check": {"items": [{}]}, "cps": 9.5, "pauses": []}, 1, 12)[-1], True)

    def test_nudge_lines_only_in_nudged_prompts(self):
        j = record.parse_job(json.dumps(job("sl")))
        base = record.prompt(j, j["parts"][0])
        self.assertNotIn("were a little too", base)
        self.assertIn("were a little too fast", record.prompt(j, j["parts"][0], "slower"))
        self.assertIn("were a little too slow", record.prompt(j, j["parts"][0], "faster"))

    def test_restart_keeps_takes_and_changed_parts_only(self):
        j = job("again")
        self.run_job(j)
        n1 = len(self.tts_sends("again"))
        # same job again: done, nothing sent
        code, st = self.run_job(j)
        self.assertEqual(len(self.tts_sends("again")), n1)
        # status lost (as after a crash): takes on disk are reused
        os.remove(os.path.join(record.job_dir("again"), "status.json"))
        code, st = self.run_job(j)
        self.assertEqual(st["state"], "done")
        self.assertEqual(len(self.tts_sends("again")), n1)
        # one part changed: only that part is recorded again
        j["parts"][1]["lines"][1]["text"] = "וּמֵרָחוֹק, הָאַחִים רָאוּ מִישֶׁהוּ בָּא."
        pl = record.plan(json.dumps(j))
        self.assertEqual(pl["record"], ["T2"]); self.assertEqual(pl["reuse"], ["T1", "T3"])
        code, st = self.run_job(j)
        sends = self.tts_sends("again")[n1:]
        self.assertEqual({s["part"] for s in sends}, {"T2"})
        self.assertEqual(st["state"], "done")

    def test_day_cap(self):
        old = record.DAY_CAP
        try:
            record.DAY_CAP = record.Usage("x", "y").counts()[0] + 1
            code, st = self.run_job(job("cap", parts=2, takes=1))
            self.assertEqual(len(self.tts_sends("cap")), 1)
            self.assertEqual(st["missing"], ["T2"])
            self.assertTrue(any("day cap" in e for e in st["parts"][1].get("events", [])))
        finally:
            record.DAY_CAP = old

    def test_plan_rejects_bad_jobs(self):
        for bad, word in [("{", "JSON"), ('{"name":"A B","parts":[]}', "name"), ('{"name":"x","parts":[]}', "parts"),
                          ('{"name":"x","parts":[{"id":"T1","lines":[{"id":"a","text":""}]}]}', "text"),
                          ('{"name":"x","style":"song","parts":[{"id":"T1","lines":[{"id":"a","text":"שָׁלוֹם"}]}]}', "style"),
                          ('{"name":"x","parts":[{"id":"T1","lines":[{"id":"a","text":"א"}]},{"id":"T1","lines":[{"id":"b","text":"ב"}]}]}', "unique")]:
            with self.assertRaises(record.JobError) as e:
                record.plan(bad)
            self.assertIn(word, str(e.exception))
        pl = record.plan(json.dumps(job("fresh")))
        self.assertEqual((pl["requests"], pl["max_requests"], pl["record"]), (6, 18, ["T1", "T2", "T3"]))

    def test_prompts(self):
        j = record.parse_job(json.dumps(job("p")))
        self.assertEqual((j["style"], j["pace"]), ("tale", 10))
        s = record.prompt(j, j["parts"][0])
        self.assertIn("not reading from a page", s); self.assertIn("This part: calm.", s)
        self.assertNotIn("bedtime", s); self.assertNotIn("a bit more playful", s)
        j["style"] = "story"
        s = record.prompt(j, j["parts"][0])
        self.assertIn("at bedtime", s); self.assertNotIn("playful", s); self.assertIn("This part: calm.", s)
        j["style"] = "lesson"
        self.assertIn("playful", record.prompt(j, j["parts"][0]))

    def test_publish_two_jobs_at_once(self):
        remote = os.environ["VOICE_REPO_URL"]
        subprocess.run(["git", "init", "-q", "--bare", remote], check=True)
        outs = []
        for name in ("pa", "pb"):
            d = os.path.join(TMP, "out-" + name); os.makedirs(os.path.join(d, "other"))
            open(os.path.join(d, f"{name}.mp3"), "wb").write(b"ID3" + name.encode())
            open(os.path.join(d, f"{name}.json"), "w").write("{}")
            outs.append((name, d))
        # two homes = two separate clones racing on the same remote
        res, errs = {}, []

        def go(name, d):
            try:
                env_home = os.path.join(TMP, "pubhome-" + name)
                code = (f"import os,sys; os.environ['VOICE_HOME']={env_home!r}; sys.path.insert(0,{HERE!r}); import record;"
                        f"print(record.publish({name!r}, {d!r}, {{'dur': 1}})['commit'])")
                r = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True,
                                   env={**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
                                        "GIT_COMMITTER_EMAIL": "t@t"})
                res[name] = r.stdout.strip() or r.stderr
            except Exception as e:
                errs.append(e)
        ts = [threading.Thread(target=go, args=o) for o in outs]
        [t.start() for t in ts]; [t.join() for t in ts]
        self.assertFalse(errs)
        files = subprocess.run(["git", "--git-dir", remote, "ls-tree", "-r", "--name-only", "voice"], capture_output=True,
                               text=True).stdout.split()
        self.assertEqual(sorted(files), ["voice/pa/other/.keep" if False else "voice/pa/pa.json", "voice/pa/pa.mp3",
                                         "voice/pb/pb.json", "voice/pb/pb.mp3"], res)
        # the branch holds only recordings: its root commit has only voice/
        root = subprocess.run(["git", "--git-dir", remote, "rev-list", "--max-parents=0", "voice"], capture_output=True,
                              text=True).stdout.split()
        self.assertEqual(len(root), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
