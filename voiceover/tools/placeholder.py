#!/usr/bin/env python3
"""Placeholder Hebrew voice with the macOS voice Carmit (`say`), no network, no cost.

Usage: placeholder.py <in_dir> <out_dir> [--rate 155] [--gap 0.30] [--pad 0.03] [--voice Carmit] [--letter-names]

<in_dir>/<lesson>.json = {"lesson": "zman", "items": [{"id": "a.0", "text": "..."}, ...]}  (Hebrew with nikud)
For every lesson it writes:
  <out_dir>/<lesson>.mp3   all items in order, 0.30 s of silence between them; mono, 24 kHz, 40 kbps, ~-16 LUFS
  <out_dir>/<lesson>.json  {"dur": total seconds, "t": {"a.0": [start, end], ...}}  (3 decimals)
Each item is spoken by one `say` call and trimmed to ~0.03 s of silence at both ends; [start, end] is that trimmed
piece inside the lesson file (times as decoded by ffmpeg, which honours the MP3's gapless header).

Letters with a geresh: Carmit says the letter's name for "ק׳" by herself (tested for all 22 letters), but reads an
ASCII/typographic apostrophe ("ק'", "ק’") as something else, so those are turned into a real geresh. With
--letter-names a standalone letter + geresh is replaced by the letter's pointed name instead.
"""
import argparse, json, math, os, re, struct, subprocess, sys, tempfile

SR = 24000
NAMES = {"א": "אָלֶף", "ב": "בֵּית", "ג": "גִּימֶל", "ד": "דָּלֶת", "ה": "הֵא", "ו": "וָו", "ז": "זַיִן", "ח": "חֵית",
         "ט": "טֵית", "י": "יוֹד", "כ": "כַּף", "ך": "כַּף", "ל": "לָמֶד", "מ": "מֵם", "ם": "מֵם", "נ": "נוּן", "ן": "נוּן",
         "ס": "סָמֶךְ", "ע": "עַיִן", "פ": "פֵּא", "ף": "פֵּא", "צ": "צָדִי", "ץ": "צָדִי", "ק": "קוּף", "ר": "רֵישׁ",
         "ש": "שִׁין", "ת": "תָּו"}
HEB = "\u05D0-\u05EA"
POINTS = "\u0591-\u05C7"
# a standalone letter (maybe with points) followed by a geresh-like mark, not inside a word
LETTER_GERESH = re.compile(f"(?<![{HEB}{POINTS}])([{HEB}])[{POINTS}]*[\u05F3'\u2019`\u00B4]+(?![{HEB}])")


def prepare(text, letter_names=False):
    if letter_names:
        return LETTER_GERESH.sub(lambda m: NAMES[m.group(1)], text)
    return LETTER_GERESH.sub(lambda m: m.group(1) + "\u05F3", text)


def run(*cmd, **kw):
    return subprocess.run(cmd, check=True, capture_output=True, **kw)


def speak(text, voice, rate):
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as f:
        path = f.name
    try:
        run("say", "-v", voice, "-r", str(rate), "--file-format=WAVE", f"--data-format=LEI16@{SR}", "-o", path, text)
        return decode(path)
    finally:
        os.remove(path)


def decode(path):
    """Mono 16-bit samples at SR, decoded by ffmpeg (also strips any WAV/MP3 header or encoder padding)."""
    raw = run("ffmpeg", "-v", "error", "-i", path, "-ac", "1", "-ar", str(SR), "-f", "s16le", "-").stdout
    return list(struct.unpack(f"<{len(raw) // 2}h", raw))


def trim(x, pad, floor_db=-45.0, frame=0.005):
    """Leading/trailing silence set to `pad` s before the first and after the last 5 ms frame above `floor_db`
    (cut when longer, padded with silence when shorter)."""
    n = max(1, int(frame * SR))
    thr = (10 ** (floor_db / 20) * 32768) ** 2
    loud = [i for i in range(0, len(x), n) if sum(v * v for v in x[i:i + n]) / max(1, len(x[i:i + n])) > thr]
    if not loud:
        return []
    p = int(pad * SR)
    first, end = loud[0], min(len(x), loud[-1] + n)
    a, b = max(0, first - p), min(len(x), end + p)
    # Carmit often leaves less than `pad` (or nothing) at an end: add silence so both ends have ~pad
    return [0] * (p - (first - a)) + x[a:b] + [0] * (p - (b - end))


def ff_stats(path):
    log = run("ffmpeg", "-hide_banner", "-nostats", "-i", path, "-af", "ebur128=peak=true", "-f", "null", "-").stderr.decode()
    i = float(re.findall(r"I:\s+(-?[\d.]+) LUFS", log)[-1])
    peak = float(re.findall(r"Peak:\s+(-?[\d.inf]+) dBFS", log)[-1])
    return i, peak


def lesson(path, out_dir, a):
    data = json.load(open(path))
    name = data.get("lesson") or os.path.splitext(os.path.basename(path))[0]
    pcm, times = [], {}
    gap = [0] * int(round(a.gap * SR))
    for k, item in enumerate(data["items"]):
        piece = trim(speak(prepare(item["text"], a.letter_names), a.voice, a.rate), a.pad)
        if not piece:
            sys.exit(f"{name} {item['id']}: say produced no sound")
        if k:
            pcm += gap
        start = len(pcm)
        pcm += piece
        times[item["id"]] = [start / SR, len(pcm) / SR]
    os.makedirs(out_dir, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        raw = os.path.join(tmp, "raw.wav")
        with open(raw, "wb") as f:  # minimal WAV header + samples
            body = struct.pack(f"<{len(pcm)}h", *pcm)
            f.write(b"RIFF" + struct.pack("<I", 36 + len(body)) + b"WAVEfmt " +
                    struct.pack("<IHHIIHH", 16, 1, 1, SR, SR * 2, 2, 16) + b"data" + struct.pack("<I", len(body)) + body)
        mp3 = os.path.join(out_dir, f"{name}.mp3")
        i, peak = ff_stats(raw)
        gain = -16.0 - i
        for _ in range(3):  # gain to -16 LUFS; a delay-compensated limiter only if the peaks would go over -1 dBFS
            af = f"volume={gain:.2f}dB" + (",alimiter=limit=0.89:level=false:latency=1:attack=2:release=50"
                                          if peak + gain > -1.0 else "")
            run("ffmpeg", "-y", "-v", "error", "-i", raw, "-af", af, "-ac", "1", "-ar", str(SR),
                "-c:a", "libmp3lame", "-b:a", "40k", mp3)
            got, _ = ff_stats(mp3)
            if abs(got + 16) <= 0.5:
                break
            gain += -16 - got
        dec = decode(mp3)
    dur = len(dec) / SR
    out = {"dur": round(dur, 3), "t": {k: [round(s, 3), round(e, 3)] for k, (s, e) in times.items()}}
    json.dump(out, open(os.path.join(out_dir, f"{name}.json"), "w"), ensure_ascii=False)
    # sanity: the decoded file has the same length as what was built, and every gap is silent
    drift = dur - len(pcm) / SR
    loud_gaps = [k for k, (s, e) in times.items() if e < dur - 0.05 and
                 max((abs(v) for v in dec[int((e + 0.03) * SR):int((e + a.gap - 0.03) * SR)]), default=0) > 330]
    print(f"{name}: {len(times)} items, {dur:.3f} s, {got:.1f} LUFS, length drift {drift * 1000:.1f} ms"
          + (f", NOT SILENT gaps after {loud_gaps}" if loud_gaps else ""))
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("in_dir"); ap.add_argument("out_dir")
    ap.add_argument("--voice", default="Carmit")
    ap.add_argument("--rate", type=int, default=155, help="words per minute for say (155 suits an 8-year-old)")
    ap.add_argument("--gap", type=float, default=0.30)
    ap.add_argument("--pad", type=float, default=0.03)
    ap.add_argument("--letter-names", action="store_true", help="replace a standalone letter + geresh by its name")
    a = ap.parse_args()
    if os.path.realpath(a.in_dir) == os.path.realpath(a.out_dir):
        sys.exit("out_dir must differ from in_dir (the output <lesson>.json would overwrite the input)")
    files = sorted(f for f in os.listdir(a.in_dir) if f.endswith(".json"))
    if not files:
        sys.exit(f"no <lesson>.json in {a.in_dir}")
    for f in files:
        lesson(os.path.join(a.in_dir, f), a.out_dir, a)


if __name__ == "__main__":
    main()
