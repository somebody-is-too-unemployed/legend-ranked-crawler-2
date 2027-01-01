// Ranked crawler for every league (Legend I/II/III and all the leagues below; TARGET_LEAGUES narrows it).
//
//   seeds (players + Legend I clans)
//     -> /players/<tag>                          league + this week's ranked group (currentLeagueGroupTag / SeasonId)
//     -> /leaguegroup/<group>/<season>?playerTag=<tag>
//                                                 the 100 group members + THAT player's complete attack & defense log
//     -> repeat for all 100 members (they share the group, so no profile call is needed for them)
//     -> every member's clan -> /clans/<tag>/members -> new Legend II/III players -> their groups -> ...
//
// Work is picked in priority order, so each call is as productive as possible:
//   1 new logs for this week's groups   2 finalize last week's logs   3 profiles (finds new groups)
//   4 clan scans (finds new players)    5 live refresh of this week's logs / old clans
import fs from 'node:fs';
import { env, nowSec, norm, enc, sleep, leagueCode, isLegendTier, DEFAULT_LEAGUES, leagueOf, readTagFile, parseTags, readJson, writeJson, readGz, paths, SEASON_SECONDS, DATA_DIR } from './lib.mjs';
import { api, apiStats, API_KEY, API_BASE } from './api.mjs';
import { Store } from './store.mjs';

if (!API_KEY) { console.error('COC_API_KEY (or COC_API_KEY_RANKED) is not set: add it as a repository secret (Settings > Secrets and variables > Actions)'); process.exit(1); }

// ---------- config ----------
// What this run does. Each GitHub workflow runs one mode:  crawl = discovery (profiles, clan scans, first logs of new groups) + the final sweep of a finished week;
// refresh = only re-read this week's logs (priority lane, then stalest first);  finalize = only the final sweep of last week;  all = everything in one run (local use).
const MODE = String(env.MODE || 'all').toLowerCase();
if (!['all', 'crawl', 'refresh', 'finalize'].includes(MODE)) { console.error(`MODE must be all, crawl, refresh or finalize (got "${env.MODE}")`); process.exit(1); }
const DO_DISCOVER = MODE === 'all' || MODE === 'crawl';
const DO_REFRESH = MODE === 'all' || MODE === 'refresh';
const DO_FINAL = MODE !== 'refresh';
const MAX_MINUTES = Math.min(Number(env.MAX_MINUTES) || 30, Number(env.MINUTES_CAP) || 40); // hard cap: a job (restore + crawl + publish) stays under 45 min whatever the dispatcher asks for
const CONCURRENCY = Number(env.CONCURRENCY) || 48;
// Default: Dragon 28-30, Electro 31-33, Legend II and III. Override with TARGET_LEAGUES = 'ALL' (every league) or a comma list of tier codes, e.g. TARGET_LEAGUES=L1,L2,L3 or L2,L3 for the old behaviour.
// Codes: L1 L2 L3 for Legend I/II/III, otherwise the league name as a slug (electro-32, dragon, ...); see leagueCode() in lib.mjs.
const TARGET_LIST = String(env.TARGET_LEAGUES || DEFAULT_LEAGUES).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const TARGET_ALL = TARGET_LIST.includes('all');
const TARGETS = new Set(TARGET_LIST.map(s => (/^l[123]$/.test(s) ? s.toUpperCase() : s)));
const isTarget = t => !!t && t !== 'unranked' && t !== 'other' && (TARGET_ALL || TARGETS.has(t));
const ARMIES = (env.ARMIES ?? '1') !== '0';                 // read /battlelog once per player to get their current (latest) attack army
const BATTLE_TYPES = (env.BATTLE_TYPES || 'ranked').split(',').map(s => s.trim().toLowerCase()); // only battleType "ranked" counts
const CRAWL_PREVIOUS = (env.CRAWL_PREVIOUS ?? '0') === '1'; // also crawl each profiled player's previous-week group (league of that group is unknown)
const FINALIZE = (env.FINALIZE ?? '1') !== '0';             // after the week rolls over, re-read last week's logs once so they are final
const REFRESH_SHARE = Number(env.REFRESH_SHARE ?? 0.2);       // share of tasks kept for live refresh while there is still discovery work
const ARMY_TTL = Number(env.ARMY_TTL_HOURS || 24) * 3600;    // an army newer than this is not looked up again
const PROBE_MIN = Number(env.PROBE_MIN) || 30;               // each of this week's groups is checked for new battles this often (one call per group)
const WEIGHTS = Object.fromEntries(String(env.LEAGUE_WEIGHTS || 'L1=5,L2=4,L3=3,electro-33=3,electro-32=2,electro-31=2').split(',').map(s => s.split('=')).map(([k, v]) => [k.trim().toLowerCase(), Number(v) || 1]));
const weight = l => WEIGHTS[String(l || '').toLowerCase()] || 1; // higher = served first; unlisted leagues are 1
const NO_GROUP_AFTER_HOURS = Number(env.NO_GROUP_AFTER_HOURS ?? 6); // a ranked player with no ranked group this long into the week isn't in one: stop re-profiling them until next week
const CLAN_TTL_HOURS = Number(env.CLAN_TTL_HOURS ?? 168);   // re-scan a clan after this long (finds newly promoted members)
const FINAL_WINDOW_HOURS = Number(env.FINAL_WINDOW_HOURS ?? 24); // the final army sweep only runs this long after a week ended (older battle logs no longer hold that week)
const PROFILE_RETRY_MIN = Number(env.PROFILE_RETRY_MIN ?? 360);
const SEASON_ANCHOR = Number(env.SEASON_ANCHOR || 1796014800); // any known season id; others are +/- 7 days
const KEEP_WEEKS = Number(env.KEEP_WEEKS || 0);             // 0 = keep every week
const SAVE_EVERY_MIN = Number(env.SAVE_EVERY_MIN || 5);
const LIMIT_CALLS = Number(env.MAX_CALLS || 0);             // >0 = stop after N API calls (test runs)

const S = new Store();
const started = Date.now();
const deadline = started + MAX_MINUTES * 60_000;
// Last line of defence against a run that never ends (this is what used to hit the 55 min job limit): whatever is stuck, save and exit 5 min after the budget.
setTimeout(() => { console.error('watchdog: still running 5 min past the budget - saving and exiting'); try { S.save(); } catch (e) { console.error('watchdog save failed:', e.message); } process.exit(0); }, (MAX_MINUTES + 5) * 60_000);
let stopping = false, fatal = null;
const c = { log: 0, logFinal: 0, logRefresh: 0, profile: 0, clan: 0, fail: 0, newPlayers: 0, newGroups: 0, newClans: 0,
            logMismatch: 0, probe: 0, unchanged: 0, armyHarvest: 0, armySaved: 0, armyFound: 0, armyNone: 0, armyFinal: 0, armyFinalNone: 0, finalFail: 0, thFetched: 0, thHigh: 0, gone: 0, leagueNames: {}, seedsOutsideTarget: [], clanMembersNoLeague: 0 };

// ---------- time / season ----------
const anchorSeason = () => SEASON_ANCHOR + Math.floor((nowSec() - SEASON_ANCHOR) / SEASON_SECONDS) * SEASON_SECONDS;
const cur = () => S.meta.season;
const prev = () => S.meta.season - SEASON_SECONDS;

// ---------- queues ----------
class Queue { // higher league weight first, first-in first-out inside a weight
  constructor() { this.b = new Map(); this.size = 0; }
  push(x) { const w = x?.league ? weight(x.league) : 1; let q = this.b.get(w); if (!q) this.b.set(w, q = { a: [], i: 0 }); q.a.push(x); this.size++; }
  pop() { let best = -Infinity, bq; for (const [w, q] of this.b) if (q.i < q.a.length && w > best) { best = w; bq = q; } if (!bq) return undefined; this.size--; return bq.a[bq.i++]; }
}
const qNew = new Queue(), qFinal = new Queue(), qArmy = new Queue(), qProf = new Queue(), qClan0 = new Queue(), qClan1 = new Queue(), qRefresh = new Queue(), qClan2 = new Queue();
let probes = [], lastProbeScan = 0, nTasks = 0, nRefresh = 0;
// army and town hall lookups wait in their own queues: other members' battle logs usually answer them for free first
const TH_OFFSET = Number(env.TH_OFFSET ?? 1); // see harvest(); thHigh in the run summary counts values that came out too high
const qFix = []; let fixBuilt = false;
const qLive = [], qTh = [], queuedLive = new Set(), queuedTh = new Set();
function later(queue, set, job) { const k = `${job.season}|${job.tag}`; if (!set.has(k)) { set.add(k); queue.push(job); } }
function takeRandom(queue) { if (!queue.length) return undefined; const i = Math.floor(Math.random() * queue.length), x = queue[i]; queue[i] = queue[queue.length - 1]; queue.pop(); return x; } // random: parallel workers land in different groups
const pendingRefresh = new Set(), probing = new Set();
const queuedLog = new Set(), queuedProf = new Set(), queuedClan = new Set(), inflight = new Set();

function needProfile(p) {
  if (!p || p.x) return false;
  if (p.l && !isTarget(p.l)) return false;
  if (p.cg && p.cg[1] >= cur()) return false;
  if (p.ng === cur()) return false;              // profiled: no ranked group this week
  if (p.pt && nowSec() - p.pt < PROFILE_RETRY_MIN * 60) return false;
  return true;
}
function enqueueProfile(tag) {
  if (queuedProf.has(tag) || !needProfile(S.players[tag])) return;
  queuedProf.add(tag); qProf.push(tag);
}
function logWanted(kind, season, tag) {
  const lt = S.players[tag]?.lt?.[season];
  const end = season + SEASON_SECONDS;
  if (kind === 'new') return !lt;
  return !lt || lt < end; // final
}
function enqueueLog(season, group, tag, league) {
  const k = `${season}|${tag}`;
  if (queuedLog.has(k)) return;
  let kind = null;
  if (season === cur()) kind = 'new';
  else if (season === prev() && (FINALIZE || CRAWL_PREVIOUS)) kind = 'final';
  if (!kind || !logWanted(kind, season, tag)) return;
  queuedLog.add(k);
  (kind === 'new' ? qNew : qFinal).push({ kind, season, group, tag, league });
}
function noteClan(tag, name, src = 'found') {
  if (!tag) return;
  tag = norm(tag);
  const cl = S.clans[tag];
  if (cl) { if (name && !cl.n) cl.n = name; return; }
  S.clans[tag] = { n: name || null, src }; c.newClans++;
  queuedClan.add(tag); (src === 'found' ? qClan1 : qClan0).push(tag);
}
function registerGroup(season, group, league) {
  const key = `${season}|${group}`;
  if (!S.groups[key]) { S.groups[key] = { s: season, g: group, l: league ?? null, m: [], ts: 0 }; c.newGroups++; }
  else if (league && !S.groups[key].l) S.groups[key].l = league;
  return S.groups[key];
}

// ---------- seeds ----------
async function loadSeeds() {
  const tags = [...readTagFile('seeds/players.txt'), ...parseTags(env.SEED_PLAYERS)];
  for (const tag of tags) {
    const p = S.players[tag] ||= (c.newPlayers++, {});
    p.sd = 1;
    if (p.l === 'other') p.l = undefined; // seeds are always re-checked
  }
  for (const tag of readTagFile('seeds/clans.txt')) noteClan(tag, null, 'seed');

  // current Legend I roster -> its clans (the old leaderboard repo publishes data/leaderboard.json)
  let roster = null;
  try {
    if (env.LEGEND1_ROSTER_FILE) roster = readJson(env.LEGEND1_ROSTER_FILE);
    else if (env.LEGEND1_ROSTER_URL) {
      const r = await fetch(env.LEGEND1_ROSTER_URL, { signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      roster = await r.json();
    }
  } catch (e) { console.warn(`Legend I roster not loaded: ${e.message}`); }
  if (roster) {
    const list = Array.isArray(roster) ? roster : roster.players || [];
    const clans = new Set();
    for (const pl of list) { const t = pl.clanTag || pl.clan?.tag; if (t) clans.add(norm(t)); }
    for (const t of clans) noteClan(t, null, 'l1');
    console.log(`Legend I roster: ${list.length} players, ${clans.size} clans`);
  } else if (!Object.keys(S.clans).length) console.log('No Legend I roster configured (LEGEND1_ROSTER_URL / LEGEND1_ROSTER_FILE): starting from player seeds only.');
}

// ---------- tasks ----------
async function doProfile(tag) {
  const p = S.players[tag]; c.profile++;
  const res = await api(`/players/${enc(tag)}`);
  if (res === undefined) { c.fail++; return false; }
  if (res === null) { p.x = 1; c.gone++; return true; }
  p.pt = nowSec(); p.n = res.name; p.th = res.townHallLevel; p.thv = 1;
  const lg = leagueOf(res), tier = leagueCode(lg);
  p.l = tier; p.ln = lg?.name || null;
  c.leagueNames[lg?.name || 'none'] = (c.leagueNames[lg?.name || 'none'] || 0) + 1;
  if (res.clan?.tag) { p.c = norm(res.clan.tag); p.cn = res.clan.name; if (isTarget(tier)) noteClan(p.c, p.cn); }
  if (p.sd && !isTarget(tier)) c.seedsOutsideTarget.push(`${tag} (${lg?.name || 'unranked'})`);
  if (!isTarget(tier)) return true;
  const cs = res.currentLeagueSeasonId, cgT = res.currentLeagueGroupTag;
  if (cs > cur()) { S.meta.season = cs; console.log(`ranked season advanced to ${cs}`); }
  if (cs && cgT) {
    const g = norm(cgT); p.cg = [g, cs];
    registerGroup(cs, g, tier); enqueueLog(cs, g, tag, tier);
  }
  if (!(cs >= cur() && cgT) && nowSec() > cur() + NO_GROUP_AFTER_HOURS * 3600) p.ng = cur(); // no group this week (checked again next week)
  if (CRAWL_PREVIOUS && res.previousLeagueSeasonId && res.previousLeagueGroupTag) {
    const g = norm(res.previousLeagueGroupTag); p.pg = [g, res.previousLeagueSeasonId];
    registerGroup(p.pg[1], g, null); enqueueLog(p.pg[1], g, tag, null);
  }
  return true;
}

async function doClan(tag) {
  const cl = S.clans[tag]; c.clan++;
  const res = await api(`/clans/${enc(tag)}/members`);
  if (res === undefined) { c.fail++; return false; }
  cl.ts = nowSec();
  if (res === null) { cl.gone = 1; return true; }
  let legend = 0; const items = res.items || [];
  for (const m of items) {
    if (!m.tag) continue;
    const t = norm(m.tag), lgObj = leagueOf(m);
    if (!lgObj) c.clanMembersNoLeague++;
    const tier = lgObj ? leagueCode(lgObj) : null; // null = unknown -> needs a profile
    const p = S.players[t] ||= (c.newPlayers++, {});
    p.n = m.name || p.n; p.c = tag; if (m.townHallLevel) { if (!p.thv && p.th > m.townHallLevel) c.thHigh++; p.th = m.townHallLevel; p.thv = 1; }
    if (!(p.cg && p.cg[1] >= cur())) { p.l = tier ?? p.l; if (lgObj) p.ln = lgObj.name; }
    if (isLegendTier(tier)) legend++;
    if (tier === null || isTarget(tier)) enqueueProfile(t);
  }
  cl.m = items.length; cl.lg = legend;
  return true;
}

const toSec = s => { const t = Date.parse(s); return Number.isFinite(t) ? Math.floor(t / 1000) : 0; };
function parseBattleTime(s) { // 20261028T123456.000Z
  const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)/.exec(s || '');
  return m ? Math.floor(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000) : 0;
}

// The player's current army = armyShareCode of their most recent ranked attack in /battlelog
// (the league-group log has no army). Returns [code, unixTime] or null.
let battleShapeLogged = false;
async function latestArmy(tag, season = 0) {
  const bl = await api(`/players/${enc(tag)}/battlelog`);
  if (bl === undefined) return undefined; // API failure: caller may retry later
  const all = bl?.items || (Array.isArray(bl) ? bl : []);
  harvest(tag, all);
  let items = all.filter(e => e.attack === true && e.armyShareCode && BATTLE_TYPES.includes(String(e.battleType || '').toLowerCase())); // ranked AND attack: true
  const t = e => parseBattleTime(e.battleTimestamp ?? e.time ?? (typeof e.battleTime === 'string' ? e.battleTime : ''));
  // Finalizing an old week: the battle log now also holds attacks of the NEW week, so only attacks inside that week count.
  if (season) { const timed = items.filter(e => t(e) > 0); if (timed.length) items = timed.filter(e => t(e) >= season && t(e) < season + SEASON_SECONDS); }
  if (!battleShapeLogged && items.length) { battleShapeLogged = true; console.log('first ranked attack in battlelog:', JSON.stringify(items[0]).slice(0, 600)); }
  if (!items.length) return null;
  const best = items.reduce((b, e) => (t(e) > t(b) ? e : b), items[0]); // newest by time (log order if no times)
  return [best.armyShareCode, t(best)];
}

// A battle log names the opponent's town hall on every entry, and on a defense the ATTACKER's army. Opponents are in the same group,
// so one log answers both questions for many group members without a call for them.
function harvest(tag, items) {
  const s = cur(), g = S.players[tag]?.cg;
  if (!g || g[1] !== s) return;
  for (const e of items) {
    if (!e.opponentPlayerTag || !BATTLE_TYPES.includes(String(e.battleType || '').toLowerCase())) continue;
    const o = norm(e.opponentPlayerTag), q = S.players[o];
    if (!q || q.cg?.[0] !== g[0] || q.cg[1] !== s) continue;
    const th = e.opponentTownHallLevel ? e.opponentTownHallLevel + TH_OFFSET : 0;
    if (th && (!q.thv || th > q.th)) q.th = th; // a value from a profile / clan scan wins, unless this is an upgrade
    const r = S.groupFile(s, g[0]).p[o]; if (!r) continue;
    if (q.th) r.th = q.th;
    const at = parseBattleTime(e.battleTimestamp ?? e.battleTime);
    if (e.attack === false && e.armyShareCode && at >= s && at < s + SEASON_SECONDS && at > (r.at || 0)) { r.a = e.armyShareCode; r.at = at; c.armyHarvest++; }
  }
}

async function doLive({ season, group, tag, had }) {
  if (season !== cur()) return true;
  let r = S.groupFile(season, group).p[tag]; if (!r) return true;
  if ((r.at || 0) > had) c.armySaved++; // someone else's battle log already supplied a newer army
  else {
    const army = await latestArmy(tag);
    if (army === undefined) return false;
    r = S.groupFile(season, group).p[tag]; // re-read: an autosave may have dropped the cached file during the call
    if (army) { r.a = army[0]; r.at = army[1]; c.armyFound++; } else c.armyNone++;
  }
  if (!r.th) later(qTh, queuedTh, { season, group, tag });
  return true;
}

async function doTh({ season, group, tag }) {
  const p = S.players[tag] ||= {};
  if (!p.th) {
    const pr = await api(`/players/${enc(tag)}`);
    if (pr === undefined) return false;
    if (pr?.townHallLevel) { p.th = pr.townHallLevel; p.thv = 1; c.thFetched++; }
  }
  const r = S.groupFile(season, group).p[tag]; if (r && p.th) r.th = p.th;
  return true;
}

// Offense / defense summaries computed from the full league-group log, so no per-battle rows are stored.
//   o = [attacks, 3-star, 2-star, 1-star, 0-star, sum destruction %, sum trophies won attacking]
//   d = [defenses, 3-star conceded, 2-star, 1-star, 0-star (attacker got nothing), sum destruction % conceded, sum trophies won defending]
// (league trophies = offense trophies + defense trophies: defense log entries carry the trophies the DEFENDER earned)
function summarize(a, d) {
  const o = [a.length, 0, 0, 0, 0, 0, 0], df = [d.length, 0, 0, 0, 0, 0, 0];
  for (const x of a || []) { const st = Math.max(0, Math.min(3, x.stars ?? 0)); o[4 - st]++; o[5] += x.destructionPercentage ?? 0; o[6] += x.trophies ?? 0; }
  for (const x of d || []) { const st = Math.max(0, Math.min(3, x.stars ?? 0)); df[4 - st]++; df[5] += x.destructionPercentage ?? 0; df[6] += x.trophies ?? 0; }
  return { o, d: df };
}

async function doLogs(job) {
  const { kind, season, group, tag } = job;
  const res = await api(`/leaguegroup/${enc(group)}/${season}?playerTag=${enc(tag)}`);
  const p = S.players[tag] ||= {};
  p.lt ||= {};
  if (res === undefined) { c.fail++; return false; }
  if (res === null) { // group gone: don't ask again
    p.lt[season] = season + SEASON_SECONDS; c.gone++;
    const old = S.groups[`${season}|${group}`];
    if (old) { old.ts = nowSec(); if (kind === 'final') for (const t of old.m) { const q = S.players[t]; if (q) (q.lt ||= {})[season] = season + SEASON_SECONDS; } }
    return true;
  }
  const g = registerGroup(season, group, job.league);
  const members = (res.members || []).map(m => ({
    tag: norm(m.playerTag), name: m.playerName, clanTag: m.clanTag ? norm(m.clanTag) : null, clanName: m.clanName || null,
    trophies: m.leagueTrophies ?? 0, aw: m.attackWinCount || 0, al: m.attackLoseCount || 0, dw: m.defenseWinCount || 0, dl: m.defenseLoseCount || 0,
  }));
  const gf = S.groupFile(season, group, g.l);
  gf.fetched = nowSec();
  // one compact record per player: name/clan/trophies/totals refreshed from every response, performance + army only for the player whose log came back
  members.forEach((m, i) => {
    const r = gf.p[m.tag] ||= {};
    r.l = g.l; r.n = m.name; r.c = m.clanTag; r.cn = m.clanName; r.r = i + 1; r.tr = m.trophies; r.aw = m.aw; r.al = m.al; r.dw = m.dw; r.dl = m.dl;
    const known = S.players[m.tag]; if (known?.th && !r.th) r.th = known.th;
  });
  const me = gf.p[tag] ||= {};
  const prevAttacks = me.o ? me.o[0] : -1;
  Object.assign(me, summarize(res.attackLogs, res.defenseLogs));
  const own = members.find(m => m.tag === tag);
  me.ok = !!own && own.aw + own.al === me.o[0] && own.dw + own.dl === me.d[0] ? 1 : 0; // log is complete when it matches the game's own win/loss totals
  if (!me.ok) c.logMismatch++;
  me.ts = nowSec();
  p.ot = me.o[6]; p.dt = me.d[6];                // offense / defense trophies, kept on the player so the priority lists need no group files
  if (p.th) me.th = p.th;
  if (season === cur()) { // lookups are queued, not made here: harvest usually fills them in before their turn
    if (ARMIES && me.o[0] > 0 && (!me.a || (me.o[0] !== prevAttacks && nowSec() - (me.at || 0) > ARMY_TTL))) later(qLive, queuedLive, { season, group, tag, had: me.at || 0 });
    else if (!me.th) later(qTh, queuedTh, { season, group, tag });
  } else if (!me.th) later(qTh, queuedTh, { season, group, tag });
  if (ARMIES && kind === 'final' && !me.a && !me.af && armySweepOpen()) {
    // week is over: everyone who still has no army gets one last look at their battle log (only attacks inside that week count)
    const army = await latestArmy(tag, season);
    if (army === undefined) c.finalFail++;
    else { me.af = 1; if (army) { me.a = army[0]; me.at = army[1]; c.armyFinal++; } else c.armyFinalNone++; }
  }
  p.lt[season] = nowSec();
  const keep = Object.keys(p.lt).sort().slice(-3); // remember only the latest 3 seasons
  for (const k of Object.keys(p.lt)) if (!keep.includes(k)) delete p.lt[k];

  // One response carries every member's win/loss totals: only members whose totals moved need their own log read again.
  const end = season + SEASON_SECONDS;
  const live = season === cur() && DO_REFRESH, sweep = season === prev() && DO_FINAL && finalPending();
  if (live || sweep) for (const m of members) {
    const r = gf.p[m.tag], q = S.players[m.tag];
    if (m.tag === tag || !r.o || !r.d || !q?.lt?.[season] || q.lt[season] >= end) continue; // never read (new / final queues) or already complete
    const same = m.aw + m.al === r.o[0] && m.dw + m.dl === r.d[0];
    if (same) {
      q.lt[season] = nowSec(); c.unchanged++; // what is stored is still the whole log
      if (sweep && ARMIES && !r.a && !r.af && armySweepOpen()) qArmy.push({ season, group, tag: m.tag, league: g.l });
    } else if (live && !pendingRefresh.has(`${season}|${m.tag}`)) {
      pendingRefresh.add(`${season}|${m.tag}`); qRefresh.push({ kind: 'refresh', season, group, tag: m.tag, league: g.l });
    }
  }

  // every member of the group: remember the group, queue their logs, note their clans
  g.m = members.map(m => m.tag); g.ts = nowSec();
  for (const m of members) {
    const q = S.players[m.tag] ||= (c.newPlayers++, {});
    q.n = m.name || q.n;
    if (m.clanTag) { q.c = m.clanTag; q.cn = m.clanName; noteClan(m.clanTag, m.clanName); }
    if (season === cur()) { q.cg = [group, season]; if (g.l) q.l = g.l; }
    else if (season === prev()) q.pg = [group, season];
    enqueueLog(season, group, m.tag, g.l);
  }
  if (kind === 'final') c.logFinal++; else if (kind === 'refresh') c.logRefresh++; else c.log++;
  return true;
}

// Army-only pass for a finished week: players whose final log is already stored but who never got an army.
async function doArmy(job) {
  const { season, group, tag } = job;
  if (!fs.existsSync(paths.groupFile(season, group))) return true; // no stored file for that group: nothing to complete
  const gf = S.groupFile(season, group, job.league);
  const me = gf.p[tag];
  if (!me || me.a || me.af) return true;       // nothing to do (already has an army / already looked)
  const army = await latestArmy(tag, season);
  if (army === undefined) { c.finalFail++; return false; }
  me.af = 1; if (army) { me.a = army[0]; me.at = army[1]; c.armyFinal++; } else c.armyFinalNone++;
  return true;
}

// ---------- scheduler ----------
// A finished week is "final" once its logs are re-read and everyone without an army has been looked at. Until then that work
// goes BEFORE the new week's logs, so the sweep runs right after the week ends (battle logs keep rolling forward).
const armySweepOpen = () => nowSec() < cur() + FINAL_WINDOW_HOURS * 3600; // cur() is when the previous week ended
const finalPending = () => !!(FINALIZE || ARMIES) && S.meta.finalSeason !== prev();
function refreshTask() {
  let j;
  while ((j = qRefresh.pop())) { if (!inflight.has(`L${j.season}|${j.tag}`)) return { t: 'log', ...j }; }
  if (!probes.length && Date.now() - lastProbeScan > 10_000) { lastProbeScan = Date.now(); queueProbes(); }
  while ((j = probes.shift())) { if (!inflight.has(`L${j.season}|${j.tag}`)) return { t: 'log', ...j }; }
  return null;
}
function nextTask() {
  const t = pickTask();
  if (t) { nTasks++; if (t.kind === 'refresh') nRefresh++; }
  return t;
}
function pickTask() {
  let j;
  if ((j = qFix.pop())) return { t: 'fix', tag: j };
  if (fixBuilt) S.meta.thFix = 1;
  if (DO_FINAL && finalPending()) {
    while ((j = qFinal.pop())) { if (logWanted('final', j.season, j.tag) && !inflight.has(`L${j.season}|${j.tag}`)) return { t: 'log', ...j }; }
    while ((j = qArmy.pop())) { if (!inflight.has(`A${j.season}|${j.tag}`)) return { t: 'army', ...j }; }
  }
  if (DO_DISCOVER) while ((j = qNew.pop())) { if (logWanted('new', j.season, j.tag) && !inflight.has(`L${j.season}|${j.tag}`)) return { t: 'log', ...j }; }
  if (DO_FINAL) while ((j = qFinal.pop())) { if (logWanted('final', j.season, j.tag) && !inflight.has(`L${j.season}|${j.tag}`)) return { t: 'log', ...j }; }
  if (DO_REFRESH && nRefresh < REFRESH_SHARE * nTasks && (j = refreshTask())) return j;
  if (DO_DISCOVER) while ((j = qProf.pop())) { queuedProf.delete(j); if (needProfile(S.players[j]) && !inflight.has('P' + j)) return { t: 'profile', tag: j }; }
  while ((j = takeRandom(qLive))) { if (!inflight.has(`V${j.season}|${j.tag}`)) return { t: 'live', ...j }; }
  while ((j = takeRandom(qTh))) { if (!inflight.has(`T${j.season}|${j.tag}`)) return { t: 'th', ...j }; }
  if (DO_DISCOVER) for (const q of [qClan0, qClan1]) while ((j = q.pop())) { queuedClan.delete(j); const cl = S.clans[j]; if (cl && !cl.ts && !cl.gone && !inflight.has('C' + j)) return { t: 'clan', tag: j }; }
  if (DO_REFRESH && (j = refreshTask())) return j; // nothing else to do
  if (DO_DISCOVER) while ((j = qClan2.pop())) { const cl = S.clans[j]; if (cl && !cl.gone && !inflight.has('C' + j)) return { t: 'clan', tag: j }; }
  return null;
}
const keyOfTask = t => t.t === 'fix' ? `X${t.tag}` : t.t === 'live' ? `V${t.season}|${t.tag}` : t.t === 'th' ? `T${t.season}|${t.tag}` : t.t === 'army' ? `A${t.season}|${t.tag}` : t.t === 'log' ? `L${t.season}|${t.tag}` : t.t === 'profile' ? 'P' + t.tag : 'C' + t.tag;

// ---- change detection: every PROBE_MIN minutes read ONE member's log per group; the response shows who else has new battles ----
function queueProbes() {
  const now = nowSec(), due = [];
  for (const [key, g] of Object.entries(S.groups)) {
    if (g.s !== cur() || !isTarget(g.l) || probing.has(key) || now - g.ts < PROBE_MIN * 60) continue;
    let pick, oldest = Infinity; // the member read longest ago, so the probe's own log read is never wasted on the same player
    for (const t of g.m) { const lt = S.players[t]?.lt?.[g.s]; if (lt && lt < g.s + SEASON_SECONDS && lt < oldest && !pendingRefresh.has(`${g.s}|${t}`)) { oldest = lt; pick = t; } }
    if (pick) due.push({ score: (now - g.ts) * weight(g.l), key, job: { kind: 'refresh', probe: true, season: g.s, group: g.g, tag: pick, league: g.l } });
  }
  due.sort((a, b) => b.score - a.score); // stalest first, weighted by league: nobody starves
  probes = due.map(x => { probing.add(x.key); pendingRefresh.add(`${x.job.season}|${x.job.tag}`); c.probe++; return x.job; });
}

function buildQueues() {
  // players that still need a profile (seeds first)
  const tags = Object.keys(S.players);
  for (const t of tags) if (S.players[t].sd) enqueueProfile(t);
  for (const t of tags) enqueueProfile(t);
  // unfinished clans
  for (const [t, cl] of Object.entries(S.clans)) {
    if (!cl.ts && !cl.gone && !queuedClan.has(t)) { queuedClan.add(t); (cl.src === 'found' ? qClan1 : qClan0).push(t); }
    else if (cl.ts && !cl.gone && nowSec() - cl.ts > CLAN_TTL_HOURS * 3600) qClan2.push(t);
  }
  // logs still missing (previous run stopped early) / due for a live refresh
  for (const g of Object.values(S.groups)) {
    if (g.s !== cur() && g.s !== prev()) continue;
    if (!g.l && !CRAWL_PREVIOUS) continue;
    // finishing last week: stored players need no re-read unless their totals moved, so queue one probe per group and let its response decide
    if (!S.meta.thFix && g.s === cur() && (DO_REFRESH || DO_DISCOVER)) {
      fixBuilt = true;
      qFix.push(...g.m.filter(t => S.players[t]?.cg?.[1] === g.s).sort(() => Math.random() - 0.5).slice(0, 8));
    }
    const old = g.s === prev() && finalPending();
    const stored = old || g.s === cur() ? readGz(paths.groupFile(g.s, g.g), null)?.p : null;
    if (stored && g.s === cur()) for (const t of g.m) {
      const r = stored[t]; if (!r?.o) continue;
      if (ARMIES && !r.a && r.o[0] > 0) later(qLive, queuedLive, { season: g.s, group: g.g, tag: t, had: 0 });
      else if (!r.th) later(qTh, queuedTh, { season: g.s, group: g.g, tag: t });
    }
    let probed = false;
    for (const t of g.m) {
      if (old && stored?.[t]?.o && S.players[t]?.lt?.[g.s] < g.s + SEASON_SECONDS) { if (!probed) { probed = true; enqueueLog(g.s, g.g, t, g.l); } }
      else enqueueLog(g.s, g.g, t, g.l);
      if (ARMIES && g.s === prev() && finalPending() && armySweepOpen() && S.players[t]?.lt?.[g.s] >= g.s + SEASON_SECONDS) qArmy.push({ season: g.s, group: g.g, tag: t, league: g.l });
    }
  }
}

// The current ranked season id comes from the game (one profile call), not from arithmetic: only when no profile is
// available do we fall back to "anchor + n weeks".
async function probeSeason() {
  const anchor = anchorSeason();
  if (S.meta.season >= anchor) return;        // stored season is already the calendar's current one
  const probe = Object.entries(S.players).find(([, p]) => p.sd) || Object.entries(S.players).find(([, p]) => isTarget(p.l));
  let seen = 0;
  if (probe) { const r = await api(`/players/${enc(probe[0])}`); seen = r?.currentLeagueSeasonId || 0; }
  S.meta.season = seen || anchor;
  console.log(`ranked season: ${S.meta.season}${seen ? ' (confirmed by profile)' : ' (calendar guess)'}`);
}

// ---------- run ----------
async function worker() {
  while (!stopping && !fatal && Date.now() < deadline) {
    if (LIMIT_CALLS && apiStats.calls >= LIMIT_CALLS) break;
    const t = nextTask();
    if (!t) {
      if (!inflight.size) { if (MODE === 'all' && Date.now() < deadline - 30_000) { await sleep(5000); continue; } break; } // idle, but groups come due again every PROBE_MIN minutes: wait until the time is up
      await sleep(150); continue;
    }
    const k = keyOfTask(t); inflight.add(k);
    try {
      const ok = t.t === 'fix' ? (await latestArmy(t.tag)) !== undefined : t.t === 'live' ? await doLive(t) : t.t === 'th' ? await doTh(t) : t.t === 'army' ? await doArmy(t) : t.t === 'log' ? await doLogs(t) : t.t === 'profile' ? await doProfile(t.tag) : await doClan(t.tag);
      if (t.kind === 'refresh') { pendingRefresh.delete(`${t.season}|${t.tag}`); if (t.probe) probing.delete(`${t.season}|${t.group}`); }
      if (!ok && t.t === 'log') { queuedLog.delete(`${t.season}|${t.tag}`); if (t.kind === 'final') c.finalFail++; }
    } catch (e) { fatal = e; } finally { inflight.delete(k); }
  }
}

const progress = () => console.log(
  `[${Math.round((Date.now() - started) / 1000)}s] calls ${apiStats.calls} | logs ${c.log + c.logFinal + c.logRefresh} profiles ${c.profile} clans ${c.clan} | ` +
  `queued: logs ${qNew.size + qFinal.size} prof ${qProf.size} clans ${qClan0.size + qClan1.size} | players ${Object.keys(S.players).length} groups ${Object.keys(S.groups).length} fail ${c.fail}`);

// ---------- live progress (read by the GitHub Pages dashboard) ----------
// With PROGRESS_FILE set, a small JSON snapshot is rewritten every 30 s; the workflow publishes it to the `crawl-progress` branch every minute.
const PROGRESS_FILE = env.PROGRESS_FILE || '';
const callSamples = [[Date.now(), 0]];
function writeProgress(state = 'crawling') {
  if (!PROGRESS_FILE) return;
  try {
    const now = Date.now();
    callSamples.push([now, apiStats.calls]);
    while (callSamples.length > 3 && now - callSamples[0][0] > 90_000) callSamples.shift();
    const [t0, k0] = callSamples[0];
    const season = cur(), byLeague = {};
    let withLogs = 0;
    for (const p of Object.values(S.players)) { byLeague[p.l || 'unknown'] = (byLeague[p.l || 'unknown'] || 0) + 1; if (p.lt?.[season]) withLogs++; }
    const wk = Object.values(S.groups).filter(g => g.s === season);
    writeJson(PROGRESS_FILE, {
      schema: 1, state, runId: env.GITHUB_RUN_ID || null, trigger: env.GITHUB_EVENT_NAME || 'local',
      startedAt: new Date(started).toISOString(), updatedAt: new Date(now).toISOString(),
      budgetMin: MAX_MINUTES, elapsedSec: Math.round((now - started) / 1000), season,
      calls: apiStats.calls, callsPerSec: now > t0 ? +((apiStats.calls - k0) / ((now - t0) / 1000)).toFixed(1) : 0,
      errors: Object.values(apiStats.errors).reduce((n, x) => n + x, 0),
      counts: { logs: c.log + c.logFinal + c.logRefresh, profiles: c.profile, clans: c.clan, fail: c.fail, newPlayers: c.newPlayers, newGroups: c.newGroups, newClans: c.newClans, armyFound: c.armyFound, armyNone: c.armyNone },
      totals: { players: Object.keys(S.players).length, clans: Object.keys(S.clans).length, groups: Object.keys(S.groups).length,
                weekGroups: wk.length, weekPlayersInGroups: wk.reduce((n, g) => n + g.m.length, 0), playersWithLogsThisWeek: withLogs },
      playersByLeague: byLeague,
      remaining: { newLogs: qNew.size, finalLogs: qFinal.size, armySweep: qArmy.size, profiles: qProf.size, clans: qClan0.size + qClan1.size },
    });
  } catch (e) { console.warn('progress file not written:', e.message); }
}

function runSummary() {
  const byLeague = {};
  for (const p of Object.values(S.players)) byLeague[p.l || 'unknown'] = (byLeague[p.l || 'unknown'] || 0) + 1;
  const season = cur();
  const done = Object.values(S.players).filter(p => p.lt?.[season]).length;
  return {
    finishedAt: new Date().toISOString(), mode: MODE, minutes: +((Date.now() - started) / 60000).toFixed(1), season, apiBase: API_BASE,
    calls: apiStats.calls, errors: apiStats.errors, counts: c, playersByLeague: byLeague,
    totals: { players: Object.keys(S.players).length, clans: Object.keys(S.clans).length, groups: Object.keys(S.groups).length, playersWithLogsThisSeason: done },
    remaining: { newLogs: qNew.size, finalLogs: qFinal.size, profiles: qProf.size, clans: qClan0.size + qClan1.size },
    stoppedBecause: fatal ? `error: ${fatal.message}` : stopping ? 'signal' : LIMIT_CALLS && apiStats.calls >= LIMIT_CALLS ? 'call limit' : Date.now() >= deadline ? 'time budget' : 'nothing left to do',
  };
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { console.log(`${sig}: finishing in-flight calls and saving`); stopping = true; });

// One-off migration: before every league was stored, any non-Legend league was filed as 'other'. Re-file those by their stored league name
// (players without one are cleared and get re-checked when their clan is next scanned).
{ let n = 0; for (const p of Object.values(S.players)) if (p.l === 'other') { p.l = p.ln ? leagueCode({ name: p.ln }) : undefined; n++; } if (n) console.log(`migrated ${n} players filed as 'other' to per-league codes`); }
await loadSeeds();
await probeSeason();
buildQueues();
console.log(`season ${cur()} | targets ${TARGET_ALL ? 'ALL' : [...TARGETS]} | ${Object.keys(S.players).length} known players, ${Object.keys(S.clans).length} clans, ${Object.keys(S.groups).length} groups | ` +
  `queued: logs ${qNew.size + qFinal.size}, profiles ${qProf.size}, clans ${qClan0.size + qClan1.size} | mode ${MODE} | budget ${MAX_MINUTES} min @ ${env.MAX_RPS ?? 20} rps`);

writeProgress('crawling');
const ticker = setInterval(() => { progress(); writeProgress('crawling'); }, 30_000);
const saver = setInterval(() => { try { S.save(); } catch (e) { console.warn('autosave failed', e.message); } }, SAVE_EVERY_MIN * 60_000);
// Workers stop on their own at the deadline. If one is stuck inside a call that never returns, wait a short grace period and carry on
// without it (its result is simply lost) instead of hanging until the job's 55 min limit cancels everything.
const GRACE_MS = 120_000;
let graceTimer;
const giveUp = new Promise(resolve => { graceTimer = setTimeout(() => resolve('late'), Math.max(0, deadline + GRACE_MS - Date.now())); });
const finished = await Promise.race([Promise.all(Array.from({ length: CONCURRENCY }, worker)).then(() => 'done'), giveUp]);
clearTimeout(graceTimer);
if (finished === 'late') console.warn(`${inflight.size} task(s) still running ${GRACE_MS / 1000}s after the deadline: abandoning them and saving what we have`);
clearInterval(ticker); clearInterval(saver);

S.meta.lastRun = nowSec();
// Last week is final once every log was re-read and nobody without an army is left to look at (nothing failed, nothing left in the queues).
if (DO_FINAL && finalPending() && !fatal && !stopping && !qFinal.size && !qArmy.size && !c.finalFail && !inflight.size) {
  S.meta.finalSeason = prev(); S.meta.finalAt = nowSec();
  console.log(`week ${prev()} is final: ${c.armyFinal} armies found in the final sweep, ${c.armyFinalNone} players have none`);
}
const dropped = S.pruneWeeks(KEEP_WEEKS);
if (dropped.length) console.log(`pruned old weeks: ${dropped.join(', ')}`);
S.save();
progress();
const summary = runSummary();
writeJson(paths.lastRun, summary, true);
writeProgress(fatal ? 'failed' : 'analyzing');
console.log(JSON.stringify(summary, null, 2));
if (env.GITHUB_STEP_SUMMARY) {
  const fs = await import('node:fs');
  fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### Legend ranked crawl\n\n\`\`\`json\n${JSON.stringify(summary, null, 2)}\n\`\`\`\n`);
}
if (fatal) { console.error(fatal); process.exit(1); }
process.exit(0); // everything is saved: don't wait for abandoned sockets or timers
