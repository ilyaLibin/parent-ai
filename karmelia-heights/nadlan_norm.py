import re, json
MARKS = dict.fromkeys(map(ord, '‎‏‪‫‬‭‮'), None)
PREFIX = ('שדרות', "שד'", 'שד', 'רחוב', "רח'", 'סמטת', 'שביל', 'נתיב', 'משעול', 'כיכר')
EN = {'sderot moriya': 'שדרות מוריה', 'keller': 'קלר', 'رعنان': 'רענן'}
def tokens(s):
    s = (s or '').translate(MARKS).strip()
    s = EN.get(s.lower(), s)
    s = re.sub(r'["\'״׳`]', '', s)
    s = re.sub(r'[-–,.()]', ' ', s)
    t = s.split()
    while t and t[0] in (p.replace("'", '') for p in PREFIX): t = t[1:]
    out = []
    for w in t:
        w = w.replace('יי', 'י').replace('וו', 'ו')
        if len(w) > 3 and w[0] == 'ה': w = w[1:]
        out.append(w)
    return out
def skey(s): return ' '.join(sorted(tokens(s)))
def nkey(n):
    n = (n or '').translate(MARKS).strip().replace(' ', '').replace('"', '').replace("'", '')
    m = re.match(r'^(\d+)([א-תa-z]?)', n)
    return (m.group(1) + m.group(2)) if m else None

ORD = {'ראשונה':1,'ראשנה':1,'ראשון':1,'ראשו':1,'שנייה':2,'שניה':2,'שני':2,'שלישית':3,'שלישי':3,'רביעית':4,'רביעי':4,
 'חמישית':5,'חמישי':5,'שישית':6,'שישי':6,'שביעית':7,'שמינית':8,'תשיעית':9,'עשירית':10,
 'אחת עשרה':11,'שתים עשרה':12,'שתיים עשרה':12,'שלוש עשרה':13,'ארבע עשרה':14,'חמש עשרה':15,'שש עשרה':16,
 'שבע עשרה':17,'שמונה עשרה':18,'תשע עשרה':19,'עשרים':20,'עשרים ואחת':21,'עשרים ושתיים':22,'עשרים ושתים':22,
 'עשרים ושלוש':23,'עשרים וארבע':24,'עשרים וחמש':25,'עשרים ושש':26,'עשרים ושבע':27,'עשרים ושמונה':28,
 'עשרים ותשע':29,'שלושים':30,'קרקע':0,'עמודים':0,'כניסה':0}
PH = sorted(ORD, key=len, reverse=True)
def floors_of(raw):
    """floor numbers named in a deal's floor text; None if nothing readable"""
    if raw is None: return None
    s = str(raw).translate(MARKS)
    s = re.sub(r'מינוס\s*(\d+)', r' -\1 ', s)
    s = re.sub(r'מרתף\s*(-\d+)', r' \1 ', s)
    s = re.sub(r'מרתף\s*(שני|2)', ' -2 ', s)
    s = s.replace('מרתף', ' -1 ').replace('מקלט', ' -1 ')
    s = re.sub(r'קומה\s*', ' ', s)
    for p in PH: s = s.replace(p, f' {ORD[p]} ')
    nums = [int(x) for x in re.findall(r'(?<![\d])-?\d+', s)]
    nums = [n for n in nums if -5 <= n <= 60]
    return nums or None
