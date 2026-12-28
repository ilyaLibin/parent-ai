#!/usr/bin/env python3
"""Second opinion on the nikud of a script set's word lists (text model, no audio). Usage: VO_SET=<set> proofread.py"""
import json, os, sys
sys.path.insert(0, os.path.dirname(__file__))
import make

MODEL = sys.argv[1] if len(sys.argv) > 1 else "gemini-3.1-pro-preview"
lists = {cid: make.SET_MOD.word_list(cid) for cid in make.SET_MOD.WORDS}
prompt = ("You are an expert in Hebrew nikud (standard modern Hebrew, as taught in Israeli 3rd grade). "
          "These word lists are for a lesson on roots (שורש); each list is one root family, except the last which mixes ח-ב-ר and ס-פ-ר. "
          "Proofread the nikud of EVERY word: vowels, dagesh (kal/hazak), shin/sin dot, shva, and whether the spelling with nikud "
          "matches the standard pronunciation of that word. Also say if a word does not belong to its list's root.\n"
          + json.dumps(lists, ensure_ascii=False, indent=1) +
          "\nReturn JSON: for every word {list, word, correct (true/false), corrected (the right pointed form if not correct, else empty), "
          "pronunciation (Latin letters, stress in CAPS), note (short)}.")
schema = {"type": "array", "items": {"type": "object", "properties": {
    "list": {"type": "string"}, "word": {"type": "string"}, "correct": {"type": "boolean"}, "corrected": {"type": "string"},
    "pronunciation": {"type": "string"}, "note": {"type": "string"}}, "required": ["list", "word", "correct", "corrected", "pronunciation", "note"]}}
res = make.post(MODEL, {"contents": [{"parts": [{"text": prompt}]}],
                        "generationConfig": {"temperature": 0, "responseMimeType": "application/json", "responseSchema": schema}}, timeout=300)
out = json.loads(res["candidates"][0]["content"]["parts"][0]["text"])
json.dump(out, open(os.path.join(make.WORK, f"proofread-{MODEL}.json"), "w"), ensure_ascii=False, indent=1)
for r in out:
    print(("ok   " if r["correct"] else "FLAG ") + f"{r['list']} {r['word']} [{r['pronunciation']}]" + ("" if r["correct"] else f" -> {r['corrected']}: {r['note']}") + (f"  ({r['note']})" if r["correct"] and r["note"] else ""))
