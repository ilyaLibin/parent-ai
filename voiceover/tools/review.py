#!/usr/bin/env python3
"""Second opinion on the exported MP3s: a Pro model romanizes the tricky words as heard."""
import base64, concurrent.futures as cf, json, os, sys
sys.path.insert(0, os.path.dirname(__file__))
import make
from script import SCRIPT, PRON, mentions

MODEL = "gemini-3.1-pro-preview"
WORDS = {"מגמה": "MAG-ma", "לבה": "LA-va", "טוף": "tuf", "גיר": "gir", "דולומיט": "do-lo-MIT", "קירטון": "kir-TON",
         "העתק": "he'e-TEK", "עוספיה": "us-FI-ya", "דלית אל־כרמל": "DAL-yat el-KAR-mel", "זכרון יעקב": "zikh-RON ya'a-KOV",
         "בזלת": "ba-ZE-let", "ממ״ד": "ma-MAD", "תא": "ta", "שמתחתן": "she-mi-takh-TAN", "מאובן": "me-u-BAN", "נהיה": "nih-YA",
         "מכתש": "makh-TESH", "רמון": "ra-MON", "מטאור": "mete-OR", "קמר": "KE-mer", "נחלים": "nekha-LIM", "נחל": "NA-khal",
         "שחקו": "sha-kha-KU", "יעלים": "ye'e-LIM", "אמוניטים": "amo-NI-tim", "מכסה": "mikh-SE",
         "אדים": "e-DIM", "אדי מים": "e-DEY MA-yim", "לגרגר": "le-gar-GER", "זעירה": "ze'i-RA", "ענן": "a-NAN", "קופאות": "kof-OT",
         "פתיתי שלג": "pti-TEY SHE-leg", "נמסות": "ne-ma-SOT", "לחמנייה": "lakhma-ni-YA", "דינוזאור": "dino-ZA-ur"}
SCHEMA = {"type": "object", "properties": {
    "words": {"type": "array", "items": {"type": "object", "properties": {
        "word": {"type": "string"}, "heard": {"type": "string"}, "correct": {"type": "boolean"}}, "required": ["word", "heard", "correct"]}},
    "other_problems": {"type": "array", "items": {"type": "string"}},
    "ending_complete": {"type": "boolean"}, "sounds_like": {"type": "string"}},
    "required": ["words", "other_problems", "ending_complete", "sounds_like"]}


WORDS = {**WORDS, **PRON}


def review(path, cid):
    if make.SET:
        return review_pointed(path, cid)
    text = SCRIPT[cid]
    targets = {w: p for w, p in WORDS.items() if mentions(w, text)}
    prompt = (f"Hebrew children's voiceover. Intended text: <<<{text}>>>\n"
              f"For each of these words, write how it is actually pronounced in the audio (Latin letters, stressed syllable in CAPS) "
              f"and whether it matches the expected pronunciation: {json.dumps(targets, ensure_ascii=False)}.\n"
              "other_problems: any other clearly mispronounced word, missing/extra word, glitch, or non-Hebrew speech (empty if none). "
              "ending_complete: the last word is fully spoken. sounds_like: 5-10 words on the voice's style.")
    body = {"contents": [{"parts": [{"inlineData": {"mimeType": "audio/mp3", "data": base64.b64encode(open(path, "rb").read()).decode()}},
                                    {"text": prompt}]}],
            "generationConfig": {"responseMimeType": "application/json", "responseSchema": SCHEMA, "temperature": 0}}
    res = make.post(MODEL, body, timeout=300)
    return cid, json.loads(res["candidates"][0]["content"]["parts"][0]["text"])


def review_pointed(path, cid):
    """Script sets with full nikud: every word is checked against its nikud."""
    text = make.SCRIPT[cid].replace(" | ", " ")
    words = [w for w in text.replace(".", " ").replace(",", " ").replace("?", " ").replace("!", " ").replace(":", " ").split()]
    prompt = (f"Hebrew lesson for children about words; every word must sound exactly as its nikud says. Intended text with nikud: <<<{text}>>>\n"
              "For EVERY word of the intended text, in order, write how it is actually pronounced in the audio "
              "(Latin letters, stressed syllable in CAPS) and whether it matches its nikud exactly (vowels, stress, shin/sin, dagesh: "
              "e.g. בּ=b vs ב=v, כּ=k vs כ=kh, פּ=p vs פ=f). Letter names (כף, תו, בית, מם, למד, וו, סמך, פא, ריש, חית) are spoken as names. "
              f"Return exactly {len(words)} entries in `words`.\n"
              "other_problems: any missing/extra/repeated word, glitch, cut-off, or non-Hebrew speech (empty if none). "
              "ending_complete: the last word is fully spoken. sounds_like: 5-10 words on the voice's style.")
    body = {"contents": [{"parts": [{"inlineData": {"mimeType": "audio/mp3", "data": base64.b64encode(open(path, "rb").read()).decode()}},
                                    {"text": prompt}]}],
            "generationConfig": {"responseMimeType": "application/json", "responseSchema": SCHEMA, "temperature": 0}}
    res = make.post(MODEL, body, timeout=300)
    return cid, json.loads(res["candidates"][0]["content"]["parts"][0]["text"])


if __name__ == "__main__":
    d = make.OUT_DIR
    ids = sys.argv[1:] or list(make.SCRIPT)
    with cf.ThreadPoolExecutor(4) as ex:
        out = dict(ex.map(lambda c: review(os.path.join(d, f"{c}.mp3"), c), ids))
    json.dump(out, open(os.path.join(make.WORK, "review.json"), "w"), ensure_ascii=False, indent=1)
    for cid, r in out.items():
        bad = [f"{w['word']}→{w['heard']}" for w in r["words"] if not w["correct"]]
        print(cid, "BAD:" if bad or r["other_problems"] or not r["ending_complete"] else "ok", bad, r["other_problems"], "" if r["ending_complete"] else "CUT", "|", r["sounds_like"])
