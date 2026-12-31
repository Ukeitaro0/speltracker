// Speltrackerns server (Cloudflare Worker). Håller Twitch/IGDB-nyckeln hemlig och svarar appen.
// Hemligheterna TWITCH_CLIENT_ID och TWITCH_CLIENT_SECRET läggs in i Cloudflare under
// Worker → Settings → Variables and Secrets. De står aldrig i den här filen.
//
// GET /search?q=namn      → upp till 20 spel från IGDB (namn, år, omslag, plattformar, genre, utvecklare)
// GET /games?ids=1,2,3    → samma uppgifter för kända IGDB-id (max 500 per anrop)
// POST /sync              → synk mellan enheter: appen skickar sina lokala ändringar {patch}, servern slår ihop
//                           dem med det som finns sparat (senaste ändringen vinner) och svarar med resultatet.
//                           Kräver huvudet Authorization: Bearer <SYNC_KEY> (Secret i Cloudflare) och en
//                           D1-databas kopplad som DB (Bindings).
// GET /steam              → dina Steam-spel med speltid och senast spelad (sparat i D1, hämtas en gång per dygn
//                           av Cron-triggern och direkt med ?refresh=1). Samma Authorization som /sync.
//                           Kräver Secret STEAM_KEY (Steam Web API-nyckel) och variabeln STEAM_ID (SteamID64).
// GET /xbox               → dina Xbox-spel med senast spelad, via OpenXBL (xbl.io). Som /steam.
//                           Kräver Secret XBL_KEY (API-nyckel från xbl.io).
// GET /psn                → dina PlayStation-spel (PS4/PS5) med speltid och senast spelad. Som /steam.
//                           Inofficiellt (samma väg som Sonys app). Kräver Secret PSN_NPSSO: logga in på
//                           playstation.com och öppna https://ca.account.sony.com/api/v1/ssocookie – värdet "npsso".
//                           Gäller ungefär två månader, sedan måste det bytas.
// GET /times              → speltider från HowLongToBeat som Robin läst in: {t, games: {spelId: [story, +sido, 100 %, antal]}}.
// POST /times             → spara en ny sådan fil (tools/hltb_times.py). Båda med samma Authorization som /sync.
// GET /reviews            → användarbetyg: {t, games: {igdbId: [Steams app-id | 0, procent positiva, antal, IGDB-betyg, IGDB-röster]}}.
// POST /reviews {ids}     → hämta betygen på nytt för de IGDB-id:n (Steam + IGDB) och spara. Samma Authorization som /sync.
// GET /ttb?ids=1,2,3      → IGDB:s speltider (sekunder) för kända IGDB-id, reserv för spel som HLTB-filen saknar.

const ALLOWED = ['https://ukeitaro0.github.io'];
const FIELDS = 'fields name,first_release_date,cover.image_id,platforms.abbreviation,genres.name,involved_companies.company.name,involved_companies.developer,aggregated_rating,rating,collections.name;';

let tok = null, tokExp = 0;

async function token(env) {
  if (tok && Date.now() < tokExp) return tok;
  const u = 'https://id.twitch.tv/oauth2/token?grant_type=client_credentials'
    + '&client_id=' + encodeURIComponent(env.TWITCH_CLIENT_ID)
    + '&client_secret=' + encodeURIComponent(env.TWITCH_CLIENT_SECRET);
  const r = await fetch(u, { method: 'POST' });
  if (!r.ok) throw new Error('Twitch svarade ' + r.status + ' (kolla id och secret)');
  const j = await r.json();
  tok = j.access_token;
  tokExp = Date.now() + (j.expires_in - 600) * 1000;
  return tok;
}

async function igdb(env, body, what = 'games') {
  const r = await fetch('https://api.igdb.com/v4/' + what, {
    method: 'POST',
    headers: { 'Client-ID': env.TWITCH_CLIENT_ID, 'Authorization': 'Bearer ' + await token(env), 'Accept': 'application/json' },
    body,
  });
  if (!r.ok) throw new Error('IGDB svarade ' + r.status + ': ' + (await r.text()).slice(0, 200));
  return r.json();
}

// ---------- Synk ----------
// patch = {g: {spelId: {fält..., t}}, add: [spel], del: {spelId: t}, lists: [...] | null, lt}
// del: t > 0 = borttaget, t < 0 = återställt (vid tidpunkten |t|). Störst |t| vinner.
function mergePatch(a, b) {
  a = a || {}; b = b || {};
  const out = { g: {}, add: [], del: {}, lists: null, lt: 0 };
  for (const src of [a, b]) {
    for (const [id, f] of Object.entries(src.g || {})) {
      const cur = out.g[id];
      if (!cur) out.g[id] = { ...f };
      else out.g[id] = (f.t || 0) >= (cur.t || 0) ? { ...cur, ...f } : { ...f, ...cur };
    }
    for (const [id, t] of Object.entries(src.del || {})) {
      if (!(id in out.del) || Math.abs(t) > Math.abs(out.del[id])) out.del[id] = t;
    }
    for (const x of src.add || []) if (!out.add.some(y => y.id === x.id)) out.add.push(x);
    if (src.lists && (src.lt || 0) >= out.lt) { out.lists = src.lists; out.lt = src.lt || 0; }
  }
  return out;
}
function same(a, b) {   // jämför utan att läcka tid (konstant tid)
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function sync(req, env, cors) {
  if (!env.SYNC_KEY || !env.DB) return json({ error: 'Synken är inte uppsatt (SYNC_KEY eller DB saknas)' }, cors, 500);
  const auth = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/, '');
  if (!same(auth, env.SYNC_KEY)) return json({ error: 'Fel synkkod' }, cors, 401);
  const body = await req.json().catch(() => null);
  if (!body || typeof body.patch !== 'object') return json({ error: 'Ogiltig data' }, cors, 400);
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS store (k TEXT PRIMARY KEY, v TEXT NOT NULL, t INTEGER NOT NULL)').run();
  const row = await env.DB.prepare('SELECT v FROM store WHERE k = ?').bind('patch').first();
  const merged = mergePatch(row ? JSON.parse(row.v) : null, body.patch);
  const now = Date.now();
  await env.DB.prepare('INSERT INTO store (k, v, t) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, t = excluded.t')
    .bind('patch', JSON.stringify(merged), now).run();
  return json({ patch: merged, t: now }, cors);
}

// ---------- Steam ----------
// Sparas som {t, games: [[appid, namn, minuter, senast spelad (unix-sek), igdb-id|null]]}.
async function steamFetch(env) {
  if (!env.STEAM_KEY || !env.STEAM_ID) throw new Error('STEAM_KEY eller STEAM_ID saknas i Cloudflare');
  const u = 'https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/?include_appinfo=1&include_played_free_games=1'
    + '&key=' + encodeURIComponent(env.STEAM_KEY) + '&steamid=' + encodeURIComponent(env.STEAM_ID);
  const r = await fetch(u);
  if (!r.ok) throw new Error('Steam svarade ' + r.status + (r.status === 401 || r.status === 403 ? ' (kolla nyckeln)' : ''));
  const list = ((await r.json()).response || {}).games;
  if (!list) throw new Error('Steam gav inga spel – är Speldetaljer offentliga i profilens sekretessinställningar?');
  // Steams app-id → IGDB-id (external_game_source 1 = Steam), 500 åt gången
  const map = {};
  for (let i = 0; i < list.length; i += 500) {
    const ids = list.slice(i, i + 500).map(g => '"' + g.appid + '"').join(',');
    const res = await fetch('https://api.igdb.com/v4/external_games', {
      method: 'POST',
      headers: { 'Client-ID': env.TWITCH_CLIENT_ID, 'Authorization': 'Bearer ' + await token(env), 'Accept': 'application/json' },
      body: `fields game,uid; where external_game_source = 1 & uid = (${ids}); limit 500;`,
    });
    if (res.ok) (await res.json()).forEach(x => { map[x.uid] = x.game; });
  }
  const data = { t: Date.now(), games: list.map(g => [g.appid, g.name, g.playtime_forever || 0, g.rtime_last_played || 0, map[g.appid] || null]) };
  await saveStore(env, 'steam', data);
  return data;
}
// ---------- Xbox (OpenXBL) ----------
// Sparas som {t, games: [[titleId, namn, senast spelad (unix-sek), enheter]]}.
async function xboxFetch(env) {
  if (!env.XBL_KEY) throw new Error('XBL_KEY saknas i Cloudflare');
  const r = await fetch('https://xbl.io/api/v2/player/titleHistory', { headers: { 'X-Authorization': env.XBL_KEY, 'Accept': 'application/json' } });
  if (!r.ok) throw new Error('OpenXBL svarade ' + r.status + (r.status === 401 || r.status === 403 ? ' (kolla nyckeln)' : ''));
  const j = await r.json();
  const list = j.titles || (j.content && j.content.titles);
  if (!Array.isArray(list)) throw new Error('OpenXBL gav inga spel (fält: ' + Object.keys(j).join(', ').slice(0, 120) + ')');
  const last = t => { const d = t.titleHistory && t.titleHistory.lastTimePlayed; return d ? Math.floor(Date.parse(d) / 1000) || 0 : 0; };
  const data = { t: Date.now(), games: list.filter(t => t.type !== 'App').map(t => [t.titleId, t.name, last(t), (t.devices || []).join(',')]) };
  await saveStore(env, 'xbox', data);
  return data;
}
// ---------- PlayStation (inofficiellt) ----------
// npsso → engångskod → åtkomstnyckel → spellista. Sparas som {t, games: [[titleId, namn, minuter, senast (unix-sek)]]}.
const PSN_AUTH = 'https://ca.account.sony.com/api/authz/v3/oauth';
const PSN_APP = { id: '09515159-7237-4370-9b40-3806e67c0891', redirect: 'com.scee.psxandroid.scecompcall://redirect',
  basic: 'MDk1MTUxNTktNzIzNy00MzcwLTliNDAtMzgwNmU2N2MwODkxOnVjUGprYTV0bnRCMktxc1A=' };
async function psnToken(env) {
  const q = new URLSearchParams({ access_type: 'offline', client_id: PSN_APP.id, redirect_uri: PSN_APP.redirect,
    response_type: 'code', scope: 'psn:mobile.v2.core psn:clientapp' });
  const r = await fetch(PSN_AUTH + '/authorize?' + q, { headers: { Cookie: 'npsso=' + env.PSN_NPSSO }, redirect: 'manual' });
  const code = new URL(r.headers.get('Location') || 'x:/', 'x:/').searchParams.get('code');
  if (!code) throw new Error('PSN tog inte emot npsso – hämta en ny (logga in på playstation.com, se kommentaren i worker.js)');
  const t = await fetch(PSN_AUTH + '/token', {
    method: 'POST',
    headers: { 'Authorization': 'Basic ' + PSN_APP.basic, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, redirect_uri: PSN_APP.redirect, grant_type: 'authorization_code', token_format: 'jwt' }),
  });
  if (!t.ok) throw new Error('PSN-inloggningen svarade ' + t.status);
  return (await t.json()).access_token;
}
const isoMin = d => { const m = /P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?/.exec(d || ''); return m ? ((+m[1] || 0) * 24 + (+m[2] || 0)) * 60 + (+m[3] || 0) : 0; };   // "PT228H56M33S"
async function psnFetch(env) {
  if (!env.PSN_NPSSO) throw new Error('PSN_NPSSO saknas i Cloudflare');
  const tk = await psnToken(env), games = [];
  for (let off = 0, i = 0; off !== undefined && off !== null && i < 20; i++) {
    const r = await fetch('https://m.np.playstation.com/api/gamelist/v2/users/me/titles?categories=ps4_game,ps5_native_game&limit=200&offset=' + off,
      { headers: { 'Authorization': 'Bearer ' + tk } });
    if (!r.ok) throw new Error('PSN svarade ' + r.status);
    const j = await r.json();
    (j.titles || []).forEach(x => games.push([x.titleId, x.name, isoMin(x.playDuration),
      x.lastPlayedDateTime ? Math.floor(Date.parse(x.lastPlayedDateTime) / 1000) || 0 : 0]));
    off = j.nextOffset;
  }
  const data = { t: Date.now(), games };
  await saveStore(env, 'psn', data);
  return data;
}
async function saveStore(env, k, data) {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS store (k TEXT PRIMARY KEY, v TEXT NOT NULL, t INTEGER NOT NULL)').run();
  await env.DB.prepare('INSERT INTO store (k, v, t) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, t = excluded.t')
    .bind(k, JSON.stringify(data), data.t).run();
}
// GET /steam och /xbox: sparat resultat, eller hämta nu (?refresh=1 eller om inget finns sparat).
async function account(req, env, cors, url, k, fetcher) {
  if (!env.SYNC_KEY || !env.DB) return json({ error: 'Synken är inte uppsatt (SYNC_KEY eller DB saknas)' }, cors, 500);
  const auth = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/, '');
  if (!same(auth, env.SYNC_KEY)) return json({ error: 'Fel synkkod' }, cors, 401);
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS store (k TEXT PRIMARY KEY, v TEXT NOT NULL, t INTEGER NOT NULL)').run();
  const row = await env.DB.prepare('SELECT v FROM store WHERE k = ?').bind(k).first();
  if (row && url.searchParams.get('refresh') !== '1') return json(JSON.parse(row.v), cors);
  return json(await fetcher(env), cors);
}

// ---------- Speltider (HowLongToBeat) ----------
async function times(req, env, cors) {
  if (!env.SYNC_KEY || !env.DB) return json({ error: 'Synken är inte uppsatt (SYNC_KEY eller DB saknas)' }, cors, 500);
  const auth = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/, '');
  if (!same(auth, env.SYNC_KEY)) return json({ error: 'Fel synkkod' }, cors, 401);
  if (req.method === 'POST') {
    const b = await req.json().catch(() => null);
    if (!b || !b.speltider || !b.games || typeof b.games !== 'object' || !Object.keys(b.games).length)
      return json({ error: 'Det är inte en speltidsfil' }, cors, 400);
    const data = { t: Number(b.t) || Date.now(), games: b.games };
    await saveStore(env, 'times', data);
    return json(data, cors);
  }
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS store (k TEXT PRIMARY KEY, v TEXT NOT NULL, t INTEGER NOT NULL)').run();
  const row = await env.DB.prepare('SELECT v FROM store WHERE k = ?').bind('times').first();
  return json(row ? JSON.parse(row.v) : { t: 0, games: {} }, cors);
}

// ---------- Användarbetyg (Steam, IGDB som reserv) ----------
// Steams IStoreBrowseService/GetItems ger betyg för många spel per anrop, utan nyckel.
// summary_filtered = alla språk, köpta på Steam (samma siffror som butiken visar för alla språk).
async function steamReviews(apps) {
  const out = {};
  for (let i = 0; i < apps.length; i += 50) {
    const q = { ids: apps.slice(i, i + 50).map(appid => ({ appid })), context: { language: 'english', country_code: 'SE' }, data_request: { include_reviews: true } };
    const r = await fetch('https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?input_json=' + encodeURIComponent(JSON.stringify(q)));
    if (!r.ok) throw new Error('Steam svarade ' + r.status + ' (betyg)');
    (((await r.json()).response || {}).store_items || []).forEach(x => {
      const s = x.reviews && x.reviews.summary_filtered;
      if (s && s.review_count) out[x.appid] = [s.percent_positive || 0, s.review_count];
    });
  }
  return out;
}
async function reviews(req, env, cors) {
  if (!env.SYNC_KEY || !env.DB) return json({ error: 'Synken är inte uppsatt (SYNC_KEY eller DB saknas)' }, cors, 500);
  const auth = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/, '');
  if (!same(auth, env.SYNC_KEY)) return json({ error: 'Fel synkkod' }, cors, 401);
  const load = async () => {
    const row = await env.DB.prepare('SELECT v FROM store WHERE k = ?').bind('reviews').first();
    return row ? JSON.parse(row.v) : { t: 0, games: {} };
  };
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS store (k TEXT PRIMARY KEY, v TEXT NOT NULL, t INTEGER NOT NULL)').run();
  if (req.method !== 'POST') return json(await load(), cors);
  const b = await req.json().catch(() => null);
  const ids = [...new Set(((b && b.ids) || []).map(Number).filter(n => n > 0))].slice(0, 2000);
  if (!ids.length) return json({ error: 'Inga spel angivna' }, cors, 400);
  const apps = {}, ig = {};
  for (let i = 0; i < ids.length; i += 150) {
    const part = ids.slice(i, i + 150).join(',');
    (await igdb(env, `fields game,uid; where external_game_source = 1 & game = (${part}); limit 500;`, 'external_games'))
      .forEach(x => { if (/^\d+$/.test(x.uid)) (apps[x.game] = apps[x.game] || []).push(+x.uid); });
    (await igdb(env, `fields rating,rating_count; where id = (${part}); limit 500;`)).forEach(x => { ig[x.id] = x; });
  }
  const rev = await steamReviews([...new Set(Object.values(apps).flat())]);
  const fresh = {};
  ids.forEach(id => {   // flera app-id för samma spel: det med flest recensioner gäller
    const best = (apps[id] || []).filter(a => rev[a]).sort((x, y) => rev[y][1] - rev[x][1])[0];
    const g = ig[id] || {};
    fresh[id] = [best || 0, best ? rev[best][0] : 0, best ? rev[best][1] : 0, Math.round(g.rating || 0), g.rating_count || 0];
  });
  const old = await load();
  // t = senaste gången hela biblioteket hämtades (b.all); enstaka nya spel flyttar inte fram det.
  const data = { t: b.all ? Date.now() : old.t, games: { ...old.games, ...fresh } };
  await saveStore(env, 'reviews', data);
  return json(data, cors);
}

function json(data, cors, status = 200, cache = '') {
  const h = { ...cors, 'Content-Type': 'application/json; charset=utf-8' };
  if (cache) h['Cache-Control'] = cache;
  return new Response(JSON.stringify(data), { status, headers: h });
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const ok = ALLOWED.includes(origin) || origin.startsWith('http://localhost');
    const cors = { 'Access-Control-Allow-Origin': ok ? origin : ALLOWED[0], 'Access-Control-Allow-Methods': 'GET, POST',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Vary': 'Origin' };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const url = new URL(req.url);
    try {
      if (url.pathname === '/sync' && req.method === 'POST') return await sync(req, env, cors);
      if (url.pathname === '/steam') return await account(req, env, cors, url, 'steam', steamFetch);
      if (url.pathname === '/xbox') return await account(req, env, cors, url, 'xbox', xboxFetch);
      if (url.pathname === '/psn') return await account(req, env, cors, url, 'psn', psnFetch);
      if (url.pathname === '/reviews') return await reviews(req, env, cors);
      if (url.pathname === '/times') return await times(req, env, cors);
      if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) return json({ error: 'Hemligheterna saknas i Cloudflare' }, cors, 500);
      if (url.pathname === '/search') {
        const q = (url.searchParams.get('q') || '').replace(/["\\]/g, '').trim().slice(0, 100);
        if (!q) return json([], cors);
        return json(await igdb(env, `search "${q}"; ${FIELDS} where version_parent = null; limit 20;`), cors, 200, 'public, max-age=3600');
      }
      if (url.pathname === '/games') {
        const ids = (url.searchParams.get('ids') || '').split(',').map(Number).filter(n => n > 0).slice(0, 500);
        if (!ids.length) return json([], cors);
        return json(await igdb(env, `where id = (${ids.join(',')}); ${FIELDS} limit 500;`), cors, 200, 'public, max-age=86400');
      }
      if (url.pathname === '/ttb') {
        const ids = (url.searchParams.get('ids') || '').split(',').map(Number).filter(n => n > 0).slice(0, 500);
        if (!ids.length) return json([], cors);
        return json(await igdb(env, `fields game_id,hastily,normally,completely,count; where game_id = (${ids.join(',')}); limit 500;`, 'game_time_to_beats'),
          cors, 200, 'public, max-age=86400');
      }
      return json({ ok: true, app: 'speltracker', twitch: (await token(env)) ? 'ok' : 'fel',
        sync: env.SYNC_KEY && env.DB ? 'ok' : 'ej uppsatt', steam: env.STEAM_KEY && env.STEAM_ID ? 'ok' : 'ej uppsatt',
        xbox: env.XBL_KEY ? 'ok' : 'ej uppsatt', psn: env.PSN_NPSSO ? 'ok' : 'ej uppsatt' }, cors);
    } catch (e) {
      return json({ error: String(e.message || e) }, cors, 502);
    }
  },
  // Cron-trigger (Settings → Triggers → Cron, t.ex. 0 4 * * *): hämtar kontona en gång per dygn.
  async scheduled(event, env, ctx) {
    if (!env.DB) return;
    if (env.STEAM_KEY && env.STEAM_ID) ctx.waitUntil(steamFetch(env));
    if (env.XBL_KEY) ctx.waitUntil(xboxFetch(env));
    if (env.PSN_NPSSO) ctx.waitUntil(psnFetch(env));
  },
};
