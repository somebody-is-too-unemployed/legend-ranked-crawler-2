// Small per-league files the Discord bot reads (rankedGlobalStats.js): bot/<league>-groups.json and bot/<league>.json.
import fs from 'node:fs';
import path from 'node:path';

const MIN_GROUP = 50; // skip half-read groups, their average would mislead

/** Collects one group's strength (mean league trophies of its members). */
export function noteGroupStrength(map, g) {
  const tr = Object.values(g.p || {}).map(r => r.tr || 0);
  if (!g.group || !g.league || tr.length < MIN_GROUP) return;
  (map.get(g.league) || map.set(g.league, []).get(g.league)).push([g.group, Math.round(100 * tr.reduce((a, b) => a + b, 0) / tr.length) / 100]);
}

const quantiles = v => (v.length ? Array.from({ length: 101 }, (_, i) => v[Math.round(i * (v.length - 1) / 100)]) : null);
const counts = v => { const m = new Map(); for (const x of v) m.set(x, (m.get(x) || 0) + 1); return [...m].sort((a, b) => b[0] - a[0]); };

export function writeBotFiles(out, rows, groups, { generatedAt, minAttacks, minDefenses }) {
  const dir = path.join(out, 'bot');
  fs.mkdirSync(dir, { recursive: true });
  for (const [league, list] of groups) {
    list.sort((a, b) => b[1] - a[1]); // hardest first
    fs.writeFileSync(path.join(dir, `${league}-groups.json`), JSON.stringify({ generatedAt, cols: ['id', 'strength'], rows: list }));
    const off = [], def = [], offQ = [], defQ = [];
    for (const r of rows) {
      if (r.l !== league || !r.logged) continue;
      if (r.la > 0) { off.push(r.ot); if (r.la >= minAttacks) offQ.push(r.ot); }
      if (r.ld > 0) { def.push(r.dt); if (r.ld >= minDefenses) defQ.push(r.dt); }
    }
    offQ.sort((a, b) => a - b); defQ.sort((a, b) => a - b);
    fs.writeFileSync(path.join(dir, `${league}.json`), JSON.stringify({
      generatedAt, thresholds: { minAttacks, minDefenses },
      benchmarks: { offTr: { q: quantiles(offQ) }, defTr: { q: quantiles(defQ) } },
      trophyRanks: { offTr: counts(off), defTr: counts(def) },
    }));
  }
}
