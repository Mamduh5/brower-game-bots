import fs from 'node:fs';
import path from 'node:path';
import { decodeGrid, features, similarity } from '../packages/agent-player/dist/local/vision.js';
const configs = [
  { name: 'dev4', id: '3c6ce476-49ff-44c2-a481-d2d611b034ad', start: 1000, end: 14000, positive: [7192, 8817, 9608, 10692, 11596, 12384, 13416] },
  { name: 'dev5', id: 'f905cc02-10b4-41d7-8a13-92f63b138abf', start: 0, end: 11000, positive: [4844, 6056, 7051, 8570, 9323, 10605] },
  { name: 'holdout3', id: 'ea79646e-ff02-435f-b469-f94f48821a04', start: 2500, end: 14300, positive: [8602, 9468, 11013, 12021, 12901, 13782] }
];
function load(c) {
  const base = path.join('artifacts', 'desktop-teach-' + c.id);
  const demo = JSON.parse(fs.readFileSync(path.join(base, 'demonstration.json'), 'utf8'));
  const frames = demo.frames, downs = demo.events.filter(e => e.action.kind === 'key-down');
    const positive = new Set(c.positive.map(at => frames.findLastIndex(f => f.atMs <= at) - 1).filter(i => i > 0));
  const samples = [];
  for (let i = 1; i < frames.length; i++) {
    const f = frames[i], prev = frames[i - 1], dt = f.atMs - prev.atMs;
    if (f.atMs < c.start || f.atMs > c.end || dt <= 0 || dt > 200) continue;
        if (positive.has(i) && !c.positive.some(at => at - f.atMs > 0 && at - f.atMs <= 400)) continue;
    if (!positive.has(i) && (downs.some(e => Math.abs(e.atMs - f.atMs) < 300) || f.heldKeys.length || f.heldButtons.length)) continue;
    const grid = decodeGrid(fs.readFileSync(path.join(base, f.file))), old = decodeGrid(fs.readFileSync(path.join(base, prev.file))).detail, d = grid.detail;
    if (d.width !== old.width || d.height !== old.height) continue;
    const pixels = [], delta = [];
    for (let y = 0; y < d.height; y += 2) for (let x = 0; x < d.width; x += 2) { const k = (y * d.width + x) * 3; const lum = rgb => (rgb[k] + rgb[k + 1] + rgb[k + 2]) / 3; const p = lum(d.rgb); pixels.push(p); delta.push(p - lum(old.rgb)); }
    const sw = Math.ceil(d.width / 2), sh = Math.ceil(d.height / 2), bins = Array(108).fill(0), counts = Array(108).fill(0); delta.forEach((v, i) => { const b = Math.floor(Math.floor(i / sw) * 9 / sh) * 12 + Math.floor((i % sw) * 12 / sw); bins[b] += Math.abs(v); counts[b]++; }); const motion = bins.map((v, i) => counts[i] ? v / counts[i] : 0);
    samples.push({ at: f.atMs, action: positive.has(i), coarse: features(grid), pixels, delta, motion });
    }
    console.log(c.name, 'frames', frames.length, 'positives', samples.filter(s => s.action).length, 'waits', samples.filter(s => !s.action).length);
    return samples;
  }
  const datasets = configs.slice(0, process.argv.includes('--holdout') ? 3 : 2).map(load);
  function evaluate(train, test, label) {
    const n = train[0].pixels.length;
    if ([...train, ...test].some(s => s.pixels.length !== n)) throw new Error('incompatible frame dimensions');
    const weights = Array.from({length: n}, (_, i) => train.reduce((sum, s) => sum + Math.abs(s.delta[i]), 0) / train.length);
    const pos = train.filter(s => s.action), neg = train.filter(s => !s.action);
    const contrast = weights.map((_, i) => Math.abs(pos.reduce((sum, s) => sum + s.pixels[i], 0) / pos.length - neg.reduce((sum, s) => sum + s.pixels[i], 0) / neg.length));
    const contrastSum = contrast.reduce((a, b) => a + b, 0) || 1;
    const weightSum = weights.reduce((a, b) => a + b, 0) || 1;
    const dist = (a, b, w) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]) * (w ? w[i] : 1), 0) / (w === contrast ? contrastSum : w ? weightSum : n);
    for (const metric of ['coarse', 'pixels', 'temporal', 'activity', 'activity-temporal', 'contrast', 'contrast-temporal']) {
      const result = { hit: 0, miss: 0, falseAction: 0, wait: 0 };
      for (const s of test) {
        let action = Infinity, wait = Infinity;
        for (const t of train) { const w = metric.startsWith('contrast') ? contrast : metric.startsWith('activity') ? weights : null; const d = metric === 'coarse' ? 1 - similarity(s.coarse, t.coarse) : dist(s.pixels, t.pixels, w) + (metric.includes('temporal') ? dist(s.delta, t.delta, w) : 0); if (t.action) action = Math.min(action, d); else wait = Math.min(wait, d); }
        if (s.action) result[action < wait ? 'hit' : 'miss']++; else result[action < wait ? 'falseAction' : 'wait']++;
        }
        console.log(label, metric, result);
        }
      }
      evaluate(datasets[0], datasets[1], 'dev4 -> dev5');
      evaluate(datasets[1], datasets[0], 'dev5 -> dev4');
      if (process.argv.includes('--holdout')) evaluate([...datasets[0], ...datasets[1]], datasets[2], 'dev4+5 -> holdout3');
      // Diagnostic only: a class-balanced linear contrast on pixels or frame deltas.
      function centroidProbe(train, test, label, field) {
        const pos = train.filter(s => s.action), neg = train.filter(s => !s.action);
        const mean = (xs, i) => xs.reduce((sum, s) => sum + s[field][i], 0) / xs.length;
        const p = pos[0][field].map((_, i) => mean(pos, i));
        const n = neg[0][field].map((_, i) => mean(neg, i));
        const variance = p.map((_, i) => (pos.reduce((sum, s) => sum + (s[field][i] - p[i]) ** 2, 0) / pos.length + neg.reduce((sum, s) => sum + (s[field][i] - n[i]) ** 2, 0) / neg.length) / 2);
        const weights = p.map((v, i) => (v - n[i]) / (variance[i] + 0.0025));
        const score = s => s[field].reduce((sum, v, i) => sum + (v - (p[i] + n[i]) / 2) * weights[i], 0);
        const result = { hit: 0, miss: 0, falseAction: 0, wait: 0 };
        for (const s of test) result[s.action ? (score(s) > 0 ? 'hit' : 'miss') : (score(s) > 0 ? 'falseAction' : 'wait')]++;
        console.log(label, 'centroid-' + field, result);
      }
      for (const field of ['pixels', 'delta', 'motion']) {
                centroidProbe(datasets[0], datasets[1], 'dev4 -> dev5', field);
        centroidProbe(datasets[1], datasets[0], 'dev5 -> dev4', field);
      }
      // Fresh, potentially overlay-contaminated run: frozen dev4+dev5 centroid, not gameplay.
      const fresh6 = load({ name: 'fresh6', id: '9b1a9453-bc9b-4337-903c-90d2287c02dc', start: 4000, end: 15000, positive: [9201, 10085, 10717, 11338, 12205, 13492, 14339] });
      centroidProbe([...datasets[0], ...datasets[1]], fresh6, 'dev4+5 -> fresh6', 'motion');