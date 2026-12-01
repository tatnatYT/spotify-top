// Spotify Top tracker: saves each user's recently played songs every 30 minutes, so history builds up without the data export.
const ORIGINS = ['https://tatnatyt.github.io', 'http://127.0.0.1:8000'];

const cors = req => {
  const o = req.headers.get('Origin');
  return ORIGINS.includes(o) ? { 'Access-Control-Allow-Origin': o, 'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE', Vary: 'Origin' } : {};
};
const json = (req, body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...cors(req) } });

async function token(cid, params) {
  const r = await fetch('https://accounts.spotify.com/api/token', { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: cid, ...params }) });
  return r.json().catch(() => ({}));
}
// identity comes from Spotify itself: whoever owns this access token
async function whoami(access) {
  const r = await fetch('https://api.spotify.com/v1/me', { headers: { Authorization: 'Bearer ' + access } });
  return r.ok ? (await r.json()).id : null;
}

async function poll(env, u, access) {
  if (!access) {
    const t = await token(u.cid, { grant_type: 'refresh_token', refresh_token: u.rt });
    if (!t.access_token) {
      if (t.error === 'invalid_grant') await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(u.id).run(); // access was revoked: stop polling
      throw new Error(t.error || 'refresh failed');
    }
    access = t.access_token;
    if (t.refresh_token && t.refresh_token !== u.rt) await env.DB.prepare('UPDATE users SET rt = ? WHERE id = ?').bind(t.refresh_token, u.id).run();
  }
  const r = await fetch('https://api.spotify.com/v1/me/player/recently-played?limit=50' + (u.last ? '&after=' + u.last : ''),
    { headers: { Authorization: 'Bearer ' + access } });
  if (!r.ok) throw new Error('recently-played ' + r.status);
  const items = ((await r.json()).items || []).filter(i => i.track?.type === 'track' && i.played_at);
  if (!items.length) return 0;
  const add = env.DB.prepare('INSERT OR IGNORE INTO plays (user, t, ms, track, artist, uri) VALUES (?, ?, ?, ?, ?, ?)');
  // Spotify doesn't say how long each play lasted (it lists plays of 30 s or more), so the song length stands in
  const rows = items.map(i => add.bind(u.id, Date.parse(i.played_at), i.track.duration_ms, i.track.name, i.track.artists[0]?.name || '', i.track.uri));
  const last = Math.max(u.last || 0, ...items.map(i => Date.parse(i.played_at)));
  await env.DB.batch([...rows, env.DB.prepare('UPDATE users SET last = ? WHERE id = ?').bind(last, u.id)]);
  return items.length;
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(req) });
    const path = new URL(req.url).pathname;

    if (path === '/register' && req.method === 'POST') {
      const { code, verifier, redirect, cid } = await req.json().catch(() => ({}));
      if (typeof code !== 'string' || typeof verifier !== 'string' || !/^[0-9a-f]{32}$/.test(cid || '')
          || !ORIGINS.some(o => typeof redirect === 'string' && redirect.startsWith(o + '/'))) return json(req, { error: 'bad request' }, 400);
      const t = await token(cid, { grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier });
      if (!t.access_token || !t.refresh_token) return json(req, { error: t.error_description || 'Spotify refused the login' }, 400);
      const id = await whoami(t.access_token);
      if (!id) return json(req, { error: 'could not read your Spotify account' }, 403);
      await env.DB.prepare('INSERT INTO users (id, cid, rt, last, since) VALUES (?, ?, ?, 0, ?) ON CONFLICT(id) DO UPDATE SET cid = excluded.cid, rt = excluded.rt')
        .bind(id, cid, t.refresh_token, Date.now()).run();
      const u = await env.DB.prepare('SELECT id, cid, rt, last FROM users WHERE id = ?').bind(id).first();
      await poll(env, u, t.access_token).catch(() => {}); // first batch right away; the cron retries if this fails
      return json(req, { ok: true });
    }

    const auth = (req.headers.get('Authorization') || '').replace(/^Bearer /, '');
    const id = auth && await whoami(auth);
    if (!id) return json(req, { error: 'not logged in' }, 401);

    if (path === '/plays' && req.method === 'GET') {
      const user = await env.DB.prepare('SELECT since FROM users WHERE id = ?').bind(id).first();
      const { results } = await env.DB.prepare('SELECT t, ms, track, artist, uri FROM plays WHERE user = ? ORDER BY t').bind(id).all();
      return json(req, { tracking: !!user, since: user?.since || null, rows: results.map(r => [r.t, r.ms, r.track, r.artist, r.uri]) });
    }
    if (path === '/register' && req.method === 'DELETE') { // turning tracking off also deletes what was logged
      await env.DB.batch([env.DB.prepare('DELETE FROM users WHERE id = ?').bind(id), env.DB.prepare('DELETE FROM plays WHERE user = ?').bind(id)]);
      return json(req, { ok: true });
    }
    return json(req, { error: 'not found' }, 404);
  },

  async scheduled(_event, env) {
    const { results } = await env.DB.prepare('SELECT id, cid, rt, last FROM users').all();
    for (const u of results) await poll(env, u).catch(e => console.log('poll failed', u.id, e.message));
  },
};
