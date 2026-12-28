#!/usr/bin/env python3
"""Re-export the chosen takes (from the reports in .sandbox/voiceover) without calling the API."""
import json, os, sys
sys.path.insert(0, os.path.dirname(__file__))
import make
from script import SCRIPT
for cid in sys.argv[1:] or SCRIPT:
    make.export(json.load(open(f"{make.WORK}/Sulafat/{cid}-report.json"))["chosen"]["wav"], f"{make.ROOT}/voiceover/{cid}.mp3")
for v in () if sys.argv[1:] else ("Puck", "Laomedeia"):
    make.export(json.load(open(f"{make.WORK}/{v}/c1-report.json"))["chosen"]["wav"], f"{make.ROOT}/voiceover/samples/c1-{v}.mp3")
