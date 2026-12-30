#!/usr/bin/env python3
"""Gör en liten fil med speltider ur ett HowLongToBeat-dataset (Kaggle, hltb_dataset.csv).

Användning: python3 tools/hltb_times.py hltb_dataset.csv speltider.json
Resultatet läses in i appen (Inställningar → Speltider) och sparas i Robins D1-databas.
Lägg ALDRIG csv-filen eller speltider.json i repot: det är publikt och datan är HLTB:s.

Ut: {"speltider": 1, "t": ms, "games": {spelId: [story, story+sido, 100 %, antal rapporter]}}  (timmar, null = saknas)
"""
import csv, json, re, sys, time, unicodedata
from collections import defaultdict

# Spel som heter något annat (eller krockar med ett annat spel) på HLTB: vår titel → HLTB-id.
MANUAL = {
    'Super Street Fighter II: The New Challengers': 9460, 'Peggle': 6947,
    'Heroes of Might and Magic II: The Succession Wars': 4422,
    'Heroes of Might and Magic III: The Restoration of Erathia': 4425,
    'Enigmatis 2: The Mists of Ravenwood': 18404, 'Orwell: Keeping an Eye on You': 40789,
    'The Dark Pictures Anthology: The Devil in Me': 99440, 'The Dark Pictures Anthology: House of Ashes': 84604,
    'The Dark Pictures Anthology: Little Hope': 70075, 'The Dark Pictures Anthology: Man of Medan': 67361,
    "Disney's Darkwing Duck": 2258, "Disney's DuckTales": 2908, "Disney's DuckTales 2": 2909,
    "Disney's Chip 'n Dale Rescue Rangers": 1681, "Disney's Chip 'n Dale Rescue Rangers 2": 1682,
    'Broken Sword: The Smoking Mirror': 1333, 'The Secret of Monkey Island: Special Edition': 10162,
    'The Walking Dead: Season Two': 15343, 'Unheard': 64684, "Deadly Premonition: Director's Cut": 2351,
    'Heroes of Might & Magic III: HD Edition': 4425,
    'The Walking Dead': 10250, 'Mega Man III': 5828, 'Call of Duty: Warzone': 75852,
    "The Elder Scrolls IV: Oblivion - Mehrunes' Razor": 9855, 'The Elder Scrolls IV: Oblivion - The Vile Lair': 69497,
    "The Elder Scrolls IV: Oblivion - The Wizard's Tower": 69494, "The Elder Scrolls IV: Oblivion - Fighter's Stronghold": 69493,
    'Tex Murphy: The Pandora Directive': 10127, 'Scarlet Hollow': 83809,
    'The Elder Scrolls IV: Oblivion - The Orrery': 9856, 'The Elder Scrolls IV: Oblivion - The Thieves Den': 69495,
    'Final Fantasy VII Remake Intergrade': 57686, 'Slay the Princess: The Pristine Cut': 118130,
    'Donkey Kong': 2681, 'The Long Dark': 21471, 'Little Alchemy 2': 67330,
}
ROMAN = {'ii': '2', 'iii': '3', 'iv': '4', 'v': '5', 'vi': '6', 'vii': '7', 'viii': '8', 'ix': '9',
         'xi': '11', 'xii': '12', 'xiii': '13'}

def key(s):
    s = unicodedata.normalize('NFKD', s.replace('’', "'").replace('&', ' and ')).encode('ascii', 'ignore').decode()
    words = re.sub(r'[^a-z0-9]+', ' ', s.lower().replace("'", '')).split()
    return ' '.join(ROMAN.get(w, w) for w in words if w not in ('the', 'a', 'and'))

def hours(*vals):
    return next((round(float(v), 1) for v in vals if v), None)

def main(src, dst):
    by_key, by_id = defaultdict(list), {}
    for r in csv.DictReader(open(src, encoding='utf-8-sig')):
        by_key[key(r['name'])].append(r)
        by_id[int(r['id'])] = r
    out, missing = {}, []
    for g in json.load(open('data/library.json', encoding='utf-8'))['games']:
        y = int((g.get('rel') or '0')[:4] or 0)
        def off(r):
            ry = int(r['release_year'] or 0)
            return abs(ry - y) if y and ry else 50
        c = by_key.get(key(g['n']), [])
        r = by_id.get(MANUAL.get(g['n'])) or (min(c, key=lambda r: (off(r) > 1, -int(r['all_styles_polled'] or 0))) if c else None)
        if r and g['n'] not in MANUAL and 1 < off(r) and (off(r) < 50 or not y):
            print('hoppar över, annat år:', g['n'], y or 'utan år', '→', r['release_year'])
            r = None
        t = r and [hours(r['main_story'], r['single_player']), hours(r['main_plus_sides']), hours(r['completionist'])]
        if not t or not any(t):
            missing.append(g['n']); continue
        out[g['id']] = t + [int(r['all_styles_polled'] or 0)]
    json.dump({'speltider': 1, 't': int(time.time() * 1000), 'games': out}, open(dst, 'w'), separators=(',', ':'))
    print(len(out), 'spel med tid. Saknas:', len(missing), '–', '; '.join(missing))

if __name__ == '__main__':
    main(*sys.argv[1:])
