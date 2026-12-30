'use strict';
// Speltider: egen tid (g.tid) > HowLongToBeat (inläst fil, sparad i D1) > IGDB (reserv).
//   TIMES.hltb = {t, at, games: {spelId: [story, story + sidouppdrag, 100 %, antal rapporter]}}   (timmar)
//   TIMES.igdb = {at, games: {igdbId: [hastily, normally, completely, antal] | 0 (finns inte)}}    (timmar)
// Båda sparas per enhet i localStorage (st_times, st_ttb). Filen görs med tools/hltb_times.py och ligger
// aldrig i repot (publikt).

const TIMES = { hltb: ls('st_times', null), igdb: ls('st_ttb', null), err: '' };
const MAX_H = 300;   // längre än så är spel utan slut (WoW) eller felrapporter: visas inte

const dec1 = n => String(n).replace('.', ',');
const hrs = h => h < 1 ? Math.max(5, Math.round(h * 12) * 5) + '\u00a0min' : Math.round(h) + '\u00a0h';   // hårt mellanslag

// {h: timmen som visas och sorteras på, kind: 'own' | 'story' | 'plus', story, plus, full, n, src}
function timeOf(g) {
  const ok = h => h > 0 && h <= MAX_H ? h : null;
  const a = TIMES.hltb && TIMES.hltb.games[g.id];
  const b = !a && g.igdb && TIMES.igdb && TIMES.igdb.games[g.igdb];
  const o = { h: null, kind: '', story: null, plus: null, full: null, n: 0, src: '' };
  if (a) Object.assign(o, { story: ok(a[0]), plus: ok(a[1]), full: ok(a[2]), n: a[3], src: 'HowLongToBeat' });
  // IGDB: "normally" motsvarar story + sidouppdrag. "hastily" används bara om den saknas.
  else if (b) Object.assign(o, { story: b[1] ? null : ok(b[0]), plus: ok(b[1]), full: ok(b[2]), n: b[3], src: 'IGDB' });
  if (o.full && o.full <= (o.plus || o.story || 0)) o.full = null;
  if (g.tid) { o.h = g.tid; o.kind = 'own'; }
  else if (o.story) { o.h = o.story; o.kind = 'story'; }
  else if (o.plus) { o.h = o.plus; o.kind = 'plus'; }
  return o;
}
// Biblioteket: på stjärnornas plats när spelet saknar betyg.
function timeTag(g) {
  const t = timeOf(g);
  if (!t.h) return '<span></span>';
  const tip = { own: 'Egen speltid', story: 'Speltid, story', plus: 'Speltid, story + sidouppdrag' }[t.kind];
  return `<span class="tt" title="${tip}">${ico('clock', 13)}${hrs(t.h)}${t.kind === 'plus' ? ' <small class="mute">+ sido</small>' : ''}</span>`;
}
// Spelkortet: "Speltid ca 24 h · 100 % 48 h"
function timeLine(g) {
  const t = timeOf(g);
  if (!t.h) return t.full ? `Speltid 100\u00a0% ${hrs(t.full)}` : '';
  return (t.kind === 'own' ? `Egen speltid ${hrs(t.h)}` : `Speltid ca ${hrs(t.h)}${t.kind === 'plus' ? ' med sidouppdrag' : ''}`)
    + (t.full ? ` · 100\u00a0% ${hrs(t.full)}` : '');
}
// Om spelet: alla tider + egen tid
function timeBox(g) {
  const t = timeOf(g);
  const row = (k, h) => h ? `<div class="row"><span>${k}</span><span class="rv mute">${hrs(h)}</span></div><div class="sep"></div>` : '';
  const n = t.story || t.plus || t.full ? `${t.n.toLocaleString('sv-SE')} ${t.n === 1 ? 'rapport' : 'rapporter'} på ${t.src}` : 'Ingen uppgift';
  return `<div class="box"><div class="thead"><span>${ico('clock', 14)}Speltid</span><span>${n}</span></div>
    ${row('Story', t.story)}${row('Story + sidouppdrag', t.plus)}${row('100 %', t.full)}
    <label class="row"><span>Egen tid</span><input class="tidin" data-act="tid" inputmode="decimal" autocomplete="off"
      placeholder="Fyll i timmar" value="${g.tid ? dec1(g.tid) : ''}"></label></div>`;
}

// ---------- Hämta och läsa in ----------
const timesAuth = () => ({ 'Authorization': 'Bearer ' + SYNC.key });
async function loadTimes() {
  const day = 864e5;
  let changed = false;
  if (SYNC.key && !(TIMES.hltb && Date.now() - TIMES.hltb.at < day)) {
    try {
      const r = await fetch(API + '/times', { headers: timesAuth() }), d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Servern svarade ' + r.status);
      if (!d.games) throw new Error('Servern behöver uppdateras');   // gammal Worker svarar med något annat
      TIMES.hltb = { t: d.t, at: Date.now(), games: d.games };
      lsSet('st_times', TIMES.hltb);
      TIMES.err = '';
      changed = true;
    } catch (e) { TIMES.err = e.message === 'Failed to fetch' ? 'Ingen kontakt med servern' : e.message; }
  }
  // Reserv: IGDB för spel som inte finns i HLTB-filen. Frågas om igen efter 30 dagar (nya spel får tider efter hand).
  const old = TIMES.igdb && Date.now() - TIMES.igdb.at < 30 * day ? TIMES.igdb : { at: Date.now(), games: {} };
  const ask = TIMES.hltb && Object.keys(TIMES.hltb.games).length
    ? GAMES.filter(g => g.igdb && !TIMES.hltb.games[g.id] && !(g.igdb in old.games)).map(g => g.igdb).slice(0, 500) : [];
  if (ask.length) {
    try {
      const d = await (await fetch(API + '/ttb?ids=' + ask.join(','))).json();
      if (Array.isArray(d)) {
        ask.forEach(id => { old.games[id] = 0; });
        const h = s => s ? Math.round(s / 360) / 10 : null;
        d.forEach(x => { old.games[x.game_id] = [h(x.hastily), h(x.normally), h(x.completely), x.count || 0]; });
        TIMES.igdb = old;
        lsSet('st_ttb', old);
        changed = true;
      }
    } catch (e) { }   // försöker igen nästa gång
  }
  const a = document.activeElement;
  if (changed && !drag && !(a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName))) render();
}
function timesStatus() {
  if (TIMES.err) return TIMES.err;
  const n = TIMES.hltb ? Object.keys(TIMES.hltb.games).length : 0;
  return n ? n + ' spel' : 'Inte inläst';
}
function pickTimesFile() {
  const i = document.createElement('input');
  i.type = 'file';
  i.accept = '.json,application/json';
  i.onchange = () => { if (i.files[0]) i.files[0].text().then(uploadTimes); };
  i.click();
}
async function uploadTimes(text) {
  let d = null;
  try { d = JSON.parse(text); } catch (e) { }
  if (!d || !d.speltider || !d.games) { toast('Det är inte en speltidsfil'); return; }
  try {
    const r = await fetch(API + '/times', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, timesAuth()), body: text });
    const s = await r.json();
    if (!r.ok) throw new Error(s.error || 'Servern svarade ' + r.status);
    if (!s.games) throw new Error('Servern behöver uppdateras först (ny Worker-kod)');
    TIMES.hltb = { t: s.t, at: Date.now(), games: s.games };
    lsSet('st_times', TIMES.hltb);
    TIMES.err = '';
    toast(Object.keys(s.games).length + ' speltider inlästa');
    render();
    loadTimes();
  } catch (e) { toast('Gick inte: ' + (e.message === 'Failed to fetch' ? 'ingen kontakt med servern' : e.message)); }
}
