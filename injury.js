// 开赛前主力伤缺校验（nba.db 的 pstats / pm_injury 表）
//
// 1) 补抓本赛季已完赛比赛的球员上场时间（ESPN box score）→ pstats
// 2) 对台账里未开赛的比赛，抓 ESPN 伤停名单，对照各队主力 → pm_injury
//
// 主力 = 本队本季场均上场时间前 5、且场均 ≥24 分钟（出场 ≥3 场）
// 长期缺阵 = 已连续缺席本队最近 ≥5 场：市场早已定价，网页上单独显示
// 用法: node --dns-result-order=ipv4first injury.js [每次最多补抓场数=400]
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const db = new DatabaseSync(path.join(__dirname, 'nba.db'));
db.exec(`
CREATE TABLE IF NOT EXISTS pstats (game_id TEXT, team TEXT, aid TEXT, name TEXT, starter INTEGER, min INTEGER, pts INTEGER, PRIMARY KEY (game_id, aid));
CREATE TABLE IF NOT EXISTS pstats_done (game_id TEXT PRIMARY KEY, ok INTEGER, at TEXT);
CREATE TABLE IF NOT EXISTS pm_injury (
  game_id TEXT, team TEXT, aid TEXT, name TEXT,
  status TEXT,        -- ESPN 状态：Out / Doubtful / Questionable / Day-To-Day / Probable …
  detail TEXT,        -- 伤病部位或原因
  upd TEXT,           -- ESPN 该状态的更新时间
  gp INTEGER, mpg REAL, ppg REAL, rnk INTEGER,  -- 本季出场数、场均分钟、场均得分、队内分钟排名（没有出场记录为 NULL）
  missed INTEGER,     -- 已连续缺席本队几场
  first_seen TEXT, last_seen TEXT, active INTEGER, -- active=0：最近一次抓取时已不在伤停名单
  PRIMARY KEY (game_id, aid));
CREATE TABLE IF NOT EXISTS pm_injury_check (game_id TEXT PRIMARY KEY, at TEXT);  -- 每场最后一次校验时间（开赛后不再更新 = 开赛前最后状态）
`);
const MAP = { NY: 'NYK', GS: 'GSW', SA: 'SAS', NO: 'NOP', UTAH: 'UTA', WSH: 'WAS' };
const tm = a => MAP[a] || a;
const CORE_N = 5, CORE_MIN = 24, MIN_GP = 3, LONG_OUT = 5;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function getJSON(url) {
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) { if (i === 4) throw e; await sleep(1500 * (i + 1)); }
  }
}
const summary = id => getJSON(`https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=${id}`);
async function pool(list, n, f) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < list.length) await f(list[i++]); })); }

// ---------- 1) 球员上场时间 ----------
const season = db.prepare('SELECT MAX(season) s FROM games').get().s;
const limit = Number(process.argv[2]) || 400;
const insP = db.prepare('INSERT OR REPLACE INTO pstats VALUES (?,?,?,?,?,?,?)');
const doneP = db.prepare('INSERT OR REPLACE INTO pstats_done VALUES (?,?,?)');
async function boxOne(id) {
  try {
    const s = await summary(id);
    const teams = s?.boxscore?.players || [];
    db.exec('BEGIN');
    let n = 0;
    for (const t of teams) {
      const st = t.statistics?.[0]; if (!st) continue;
      const iMin = st.names.indexOf('MIN'), iPts = st.names.indexOf('PTS');
      for (const a of st.athletes || []) {
        const min = a.didNotPlay ? 0 : parseInt(a.stats?.[iMin]) || 0;
        insP.run(id, tm(t.team.abbreviation), a.athlete.id, a.athlete.displayName, a.starter ? 1 : 0, min, parseInt(a.stats?.[iPts]) || 0); n++;
      }
    }
    doneP.run(id, n ? 1 : 0, new Date().toISOString());
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} console.log(`  box ${id} 失败: ${e.message}（重跑可补）`); }
}

// ---------- 2) 未开赛比赛的伤停 ----------
// 某队截至目前的球员分钟排名，以及每人已连续缺席几场
function roster(team) {
  const games = db.prepare(`SELECT DISTINCT p.game_id FROM pstats p JOIN games g ON g.id=p.game_id WHERE p.team=? AND g.season=? ORDER BY g.date DESC, g.id DESC`).all(team, season).map(r => r.game_id);
  const rows = db.prepare(`SELECT p.aid, p.name, p.game_id, p.min, p.pts FROM pstats p JOIN games g ON g.id=p.game_id WHERE p.team=? AND g.season=?`).all(team, season);
  const P = {};
  for (const r of rows) { const o = (P[r.aid] ??= { aid: r.aid, name: r.name, gp: 0, min: 0, pts: 0, played: new Set() });
    if (r.min > 0) { o.gp++; o.min += r.min; o.pts += r.pts; o.played.add(r.game_id); } }
  const list = Object.values(P).filter(o => o.gp >= MIN_GP).map(o => ({ ...o, mpg: o.min / o.gp, ppg: o.pts / o.gp })).sort((a, b) => b.mpg - a.mpg);
  list.forEach((o, i) => o.rnk = i + 1);
  for (const o of Object.values(P)) { let k = 0; for (const g of games) { if (o.played.has(g)) break; k++; } o.missed = k; }
  return { by: Object.fromEntries(list.map(o => [o.aid, o])), all: P, teamGames: games.length };
}

const upInj = db.prepare(`INSERT INTO pm_injury VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(game_id, aid) DO UPDATE SET status=excluded.status, detail=excluded.detail, upd=excluded.upd, gp=excluded.gp, mpg=excluded.mpg,
  ppg=excluded.ppg, rnk=excluded.rnk, missed=excluded.missed, last_seen=excluded.last_seen, active=1`);
async function injOne(g, R) {
  const s = await summary(g.game_id); if (!s) return;
  const now = new Date().toISOString();
  // ESPN 偶尔返回空的伤停字段：之前有记录时跳过本次，免得把所有人误标为“名单移除”
  const had = db.prepare('SELECT COUNT(*) n FROM pm_injury WHERE game_id=? AND active=1').get(g.game_id).n;
  if (had && !(s.injuries || []).some(t => (t.injuries || []).length)) { console.log(`  ${g.away}@${g.home} 伤停字段为空，跳过`); return; }
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE pm_injury SET active=0 WHERE game_id=?').run(g.game_id);
    db.prepare('INSERT OR REPLACE INTO pm_injury_check VALUES (?,?)').run(g.game_id, now);
    for (const t of s.injuries || []) {
      const team = tm(t.team?.abbreviation || ''); const r = R[team] ??= roster(team);
      for (const p of t.injuries || []) {
        const aid = p.athlete?.id; if (!aid) continue;
        const o = r.by[aid], any = r.all[aid];
        const d = p.details || {}, detail = [d.type, d.detail].filter(Boolean).join(' · ') || null;
        upInj.run(g.game_id, team, aid, p.athlete.displayName, p.status || p.type?.description || null, detail, p.date || null,
          o ? o.gp : any ? any.gp : 0, o ? Math.round(o.mpg * 10) / 10 : null, o ? Math.round(o.ppg * 10) / 10 : null, o ? o.rnk : null,
          any ? any.missed : r.teamGames, now, now, 1);
      }
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

(async () => {
  const todo = db.prepare(`SELECT g.id FROM games g WHERE g.season=? AND g.hf IS NOT NULL AND g.id NOT IN (SELECT game_id FROM pstats_done) ORDER BY g.date DESC LIMIT ?`).all(season, limit).map(r => r.id);
  if (todo.length) { console.log(`球员上场时间：补抓 ${todo.length} 场...`); await pool(todo, 6, boxOne); }
  const now = new Date().toISOString(), soon = new Date(Date.now() + 48 * 3600e3).toISOString();
  const pend = db.prepare(`SELECT game_id, home, away, start FROM pm_ledger WHERE status='pending' AND start > ? AND start < ? ORDER BY start`).all(now, soon);
  const R = {};
  let bad = 0;
  for (const g of pend) { try { await injOne(g, R); } catch (e) { if (bad++ < 3) console.log(`  ${g.away}@${g.home} 伤停失败: ${e.message}`); } }
  console.log(`伤停校验：${pend.length} 场未开赛`);
  const isCore = r => r.rnk !== null && r.rnk <= CORE_N && r.mpg >= CORE_MIN;
  for (const g of pend) {
    const L = db.prepare(`SELECT * FROM pm_injury WHERE game_id=? AND active=1`).all(g.game_id).filter(isCore);
    const gone = db.prepare(`SELECT * FROM pm_injury WHERE game_id=? AND active=0`).all(g.game_id);
    const txt = L.map(r => `${r.team} ${r.name}(${r.status}${r.missed >= LONG_OUT ? '·长期' : ''}, ${r.mpg}分钟)`).join('，');
    console.log(`  ${g.away} @ ${g.home}  ${txt || '主力无伤停'}${gone.length ? '  名单移除：' + gone.map(r => r.team + ' ' + r.name).join('，') : ''}`);
  }
})();
