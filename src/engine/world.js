// Procedural collapsed-building generator. Deterministic per seed.
// Tiles: 0 void, 1 floor, 2 wall, 3 debris, 4 entry.
import { makeRng } from './rng.js';

export const TILE = { VOID: 0, FLOOR: 1, WALL: 2, DEBRIS: 3, ENTRY: 4 };

export function generateWorld(seed, opts = {}) {
  const W = opts.w ?? 60, H = opts.h ?? 40;
  for (let attempt = 0; attempt < 50; attempt++) {
    const w = tryGenerate(seed + attempt * 7919, W, H);
    if (w) return w;
  }
  throw new Error('world gen failed');
}

function tryGenerate(seed, W, H) {
  const rng = makeRng(seed);
  const grid = new Uint8Array(W * H).fill(TILE.FLOOR);
  const at = (x, y) => grid[y * W + x];
  const set = (x, y, v) => { grid[y * W + x] = v; };

  for (let x = 0; x < W; x++) { set(x, 0, TILE.WALL); set(x, H - 1, TILE.WALL); }
  for (let y = 0; y < H; y++) { set(0, y, TILE.WALL); set(W - 1, y, TILE.WALL); }

  // Partition walls with door gaps.
  const nV = rng.int(2, 3), nH = rng.int(2, 3);
  const vLines = [], hLines = [];
  for (let i = 0; i < nV; i++) vLines.push(rng.int(Math.floor(W * 0.18), Math.floor(W * 0.85)));
  for (let i = 0; i < nH; i++) hLines.push(rng.int(Math.floor(H * 0.2), Math.floor(H * 0.8)));
  const uniq = (a) => [...new Set(a)].sort((p, q) => p - q);
  const vl = uniq(vLines), hl = uniq(hLines);

  for (const x of vl) {
    const gaps = new Set();
    const nGaps = rng.int(2, 3);
    for (let i = 0; i < nGaps; i++) gaps.add(rng.int(2, H - 4));
    for (let y = 1; y < H - 1; y++) {
      if (gaps.has(y) || gaps.has(y - 1)) continue;
      set(x, y, TILE.WALL);
    }
  }
  for (const y of hl) {
    const gaps = new Set();
    const nGaps = rng.int(2, 3);
    for (let i = 0; i < nGaps; i++) gaps.add(rng.int(2, W - 4));
    for (let x = 1; x < W - 1; x++) {
      if (gaps.has(x) || gaps.has(x - 1)) continue;
      if (at(x, y) === TILE.WALL) continue; // keep crossings simple
      set(x, y, TILE.WALL);
    }
  }

  // Entry zone: bottom-left interior corner.
  const entryX = 2, entryY = H - 4;
  for (let dx = 0; dx < 3; dx++) for (let dy = 0; dy < 3; dy++) set(entryX + dx, entryY + dy, TILE.ENTRY);

  // Debris clusters inside rooms, away from entry and gaps.
  const nClusters = rng.int(7, 10);
  for (let c = 0; c < nClusters; c++) {
    const cx = rng.int(4, W - 5), cy = rng.int(3, H - 6);
    if (Math.abs(cx - entryX) + Math.abs(cy - entryY) < 10) continue;
    const size = rng.int(3, 8);
    for (let i = 0; i < size; i++) {
      const dx = rng.int(-2, 2), dy = rng.int(-2, 2);
      const x = cx + dx, y = cy + dy;
      if (x < 2 || y < 2 || x >= W - 2 || y >= H - 2) continue;
      if (at(x, y) === TILE.FLOOR) set(x, y, TILE.DEBRIS);
    }
  }

  // Victims weighted far from entry.
  const victims = [];
  const nV2 = rng.int(4, 6);
  let guard = 0;
  while (victims.length < nV2 && guard++ < 500) {
    const x = rng.int(3, W - 4), y = rng.int(3, H - 6);
    if (at(x, y) !== TILE.FLOOR) continue;
    if (Math.abs(x - entryX) + Math.abs(y - entryY) < W * 0.35) continue;
    if (victims.some(v => Math.abs(v.x - x) + Math.abs(v.y - y) < 6)) continue;
    victims.push({
      id: victims.length, x, y,
      heat: 0.55 + rng.next() * 0.45,       // thermal signature strength
      occlusion: rng.chance(0.35) ? 0.55 + rng.next() * 0.3 : 0,  // burial depth 0-1, reduced when debris nearby is cleared
      detected: false, stabilized: false, extracted: false,
      decay: 1.0,
    });
  }
  if (victims.length < 3) return null;

  // Decoy heat sources: broken pipes, electrical panels, fires long dead.
  const decoys = [];
  const nD = rng.int(3, 5);
  guard = 0;
  while (decoys.length < nD && guard++ < 300) {
    const x = rng.int(3, W - 4), y = rng.int(3, H - 6);
    if (at(x, y) !== TILE.FLOOR) continue;
    if (victims.some(v => Math.abs(v.x - x) + Math.abs(v.y - y) < 5)) continue;
    if (decoys.some(d => Math.abs(d.x - x) + Math.abs(d.y - y) < 5)) continue;
    decoys.push({ x, y, heat: 0.35 + rng.next() * 0.4, kind: rng.pick(['pipe', 'panel', 'fire']) });
  }

  // Connectivity check: every victim reachable from entry ignoring debris.
  if (!allReachable(grid, W, H, entryX, entryY, victims)) return null;

  return { w: W, h: H, grid, victims, decoys, entry: { x: entryX + 1, y: entryY + 1 }, seed };
}

function allReachable(grid, W, H, sx, sy, victims) {
  const seen = new Uint8Array(W * H);
  const q = [[sx, sy]];
  seen[sy * W + sx] = 1;
  while (q.length) {
    const [x, y] = q.pop();
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const i = ny * W + nx;
      if (seen[i] || grid[i] === TILE.WALL) continue;
      seen[i] = 1;
      q.push([nx, ny]);
    }
  }
  return victims.every(v => seen[v.y * W + v.x]);
}

export function tileAt(world, x, y) {
  if (x < 0 || y < 0 || x >= world.w || y >= world.h) return TILE.WALL;
  return world.grid[y * world.w + x];
}
