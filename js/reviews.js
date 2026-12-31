'use strict';
// Användarbetyg på spelkortet: Steam (procent positiva recensioner), annars IGDB:s användarbetyg.
// REV = {t, at, games: {igdbId: [app-id | 0, procent, antal, IGDB-betyg, IGDB-röster]}} från Workern (GET/POST /reviews),
// sparas per enhet i localStorage st_reviews. t = när hela biblioteket hämtades senast på servern.

let REV = ls('st_reviews', null), revBusy = false;
const MIN_VOTES = 10;   // färre röster än så säger för lite och visas inte

const votes = n => n < 10000 ? n.toLocaleString('sv-SE') : Math.round(n / 1000).toLocaleString('sv-SE') + '\u00a0tn';
const scoreTag = (label, n, unit = '', count = 0) =>
  `<span class="nb">${label} <b style="color:${scoreColor(n)}">${n}${unit}</b>${count ? ` (${votes(count)})` : ''}</span>`;
function userScore(g) {
  const x = REV && g.igdb && REV.games[g.igdb];
  if (!x) return g.ur ? scoreTag('User', g.ur) : '';   // inte hämtat än: betyget från när spelet lades till
  if (x[2] >= MIN_VOTES) return scoreTag('Steam', x[1], '\u00a0%', x[2]);
  return x[4] >= MIN_VOTES ? scoreTag('User', x[3], '', x[4]) : '';
}

// Läser serverns sparade betyg högst en gång per dygn. Nya spel hämtas direkt, hela biblioteket var 14:e dag.
async function loadReviews() {
  if (!SYNC.key || revBusy) return;
  revBusy = true;
  const call = async body => {
    const h = { 'Authorization': 'Bearer ' + SYNC.key };
    const r = await fetch(API + '/reviews', body
      ? { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, h), body: JSON.stringify(body) } : { headers: h });
    const d = await r.json();
    if (!r.ok || !d.games) throw new Error(d.error || 'Servern behöver uppdateras');   // gammal Worker svarar med något annat
    REV = { t: d.t, at: Date.now(), games: d.games };
    lsSet('st_reviews', REV);
    return true;
  };
  let changed = false;
  try {
    if (!REV || Date.now() - REV.at > 864e5) changed = await call();
    const ids = GAMES.filter(g => g.igdb).map(g => g.igdb), all = Date.now() - REV.t > 14 * 864e5;
    const ask = all ? ids : ids.filter(id => !REV.games[id]);
    if (ask.length) changed = await call({ ids: ask, all });
  } catch (e) { }   // betygen är inte viktiga nog för ett felmeddelande; nytt försök nästa gång appen visas
  revBusy = false;
  const a = document.activeElement;
  if (changed && !drag && !(a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName))) render();
}
