// Deterministic rescue simulation core. Runs identically in browser and Node.
// Gemini never moves robots here: this engine executes orders deterministically
// and exposes perception events for real visual inference outside.
import { TILE, tileAt } from './world.js';
import { astar, lineOfSight } from './pathfind.js';

export const ROBOT_TYPES = {
  scout: { speed: 1.6, sensor: 6, canClear: false, canCarry: false, label: 'SCOUT', color: '#4da3ff' },
  heavy: { speed: 0.75, sensor: 3, canClear: true, canCarry: false, label: 'HEAVY', color: '#ffb347' },
  medic: { speed: 1.1, sensor: 4, canClear: false, canCarry: true, label: 'MEDIC', color: '#5ee6a8' },
};

const CLEAR_SECONDS = 5;
const STABILIZE_SECONDS = 7;
const PERCEPTION_COOLDOWN_TICKS = 40;
const DETECT_TOLERANCE = 2.2; // cells

export function createSim(world, opts = {}) {
  const tickSeconds = opts.tickSeconds ?? 0.25;
  const missionSeconds = opts.missionSeconds ?? 600;
  const decayPerSecond = opts.decayPerSecond ?? (1 / 620);

  const robots = [
    mkRobot('scout', world.entry.x, world.entry.y),
    mkRobot('heavy', world.entry.x - 1, world.entry.y + 1),
    mkRobot('medic', world.entry.x + 1, world.entry.y + 1),
  ];

  const sim = {
    world, robots, tickSeconds, missionSeconds,
    tick: 0, time: 0, finished: false,
    fog: new Uint8Array(world.w * world.h),       // 0 unknown, 1 explored
    visible: new Uint8Array(world.w * world.h),   // recomputed per tick
    orders: {},                                    // robotId -> order
    pendingPerception: [],                         // queue for outer layer
    perceptionResults: [],                         // log of resolved events
    cooldowns: new Map(),                          // targetKey -> tick when retry allowed
    events: [],                                    // per-tick events for fx/log
    log: [],
    aftershocks: opts.aftershocks ?? defaultAftershocks(world),
    metrics: null,
    seqPerception: 1,
  };

  robots.forEach(r => { sim.orders[r.id] = { type: 'explore' }; });
  revealEntry();

  function mkRobot(type, x, y) {
    const t = ROBOT_TYPES[type];
    return {
      id: type, type, x: x + 0.5, y: y + 0.5, cx: x, cy: y,
      path: null, pathIdx: 0, moveProgress: 0, nextReplanTick: 0, frontierCache: null, frontierCacheTick: -1,
      state: 'idle', action: null, actionTicks: 0,
      carrying: null, speed: t.speed, sensor: t.sensor,
    };
  }

  function defaultAftershocks(w) {
    return [
      { atSecond: 150, count: 5, fired: false },
      { atSecond: 330, count: 7, fired: false },
    ];
  }

  function idx(x, y) { return y * world.w + x; }

  function revealEntry() {
    for (const r of robots) revealAround(r);
  }

  function blockedForLos(x, y) {
    const t = tileAt(world, x, y);
    return t === TILE.WALL || t === TILE.DEBRIS || t === TILE.VOID;
  }

  function revealAround(r) {
    const cx = Math.floor(r.x), cy = Math.floor(r.y);
    const R = r.sensor;
    for (let dy = -R; dy <= R; dy++) {
      for (let dx = -R; dx <= R; dx++) {
        const x = cx + dx, y = cy + dy;
        if (x < 0 || y < 0 || x >= world.w || y >= world.h) continue;
        if (dx * dx + dy * dy > R * R) continue;
        if (!lineOfSight(cx, cy, x, y, blockedForLos)) continue;
        sim.visible[idx(x, y)] = 1;
        sim.fog[idx(x, y)] = 1;
      }
    }
  }

  function passable(x, y) {
    const t = tileAt(world, x, y);
    return t === TILE.FLOOR || t === TILE.ENTRY;
  }

  function passableForExec(x, y) {
    // Executive pathfinding treats unknown cells as passable (optimistic),
    // debris as blocked. Robots re-path when reality disagrees.
    const t = tileAt(world, x, y);
    if (t === TILE.WALL || t === TILE.VOID || t === TILE.DEBRIS) return false;
    return true;
  }

  function emit(type, data) {
    const e = { type, tick: sim.tick, time: sim.time, ...data };
    sim.events.push(e);
    sim.log.push(e);
  }

  // ---------- orders ----------

  function setOrder(robotId, order) {
    const r = robots.find(rb => rb.id === robotId);
    if (!r) return false;
    sim.orders[robotId] = order;
    r.path = null; // force replan
    if (order.type !== 'clear' && order.type !== 'rescue') r.action = null;
    emit('order', { robot: robotId, order });
    return true;
  }

  // ---------- perception ----------

  function targetKey(kind, id) { return kind + ':' + id; }

  function scanPerception() {
    for (const r of robots) {
      const rcx = Math.floor(r.x), rcy = Math.floor(r.y);
      const check = (kind, id, x, y) => {
        const key = targetKey(kind, id);
        if ((sim.cooldowns.get(key) ?? 0) > sim.tick) return;
        if (sim.pendingPerception.some(p => p.targetKey === key)) return;
        const dx = x - rcx, dy = y - rcy;
        if (dx * dx + dy * dy > r.sensor * r.sensor) return;
        if (!lineOfSight(rcx, rcy, x, y, blockedForLos)) return;
        const radius = r.sensor + 1;
        sim.pendingPerception.push({
          id: sim.seqPerception++,
          targetKey: key, kind, targetId: id,
          robotId: r.id, cx: rcx, cy: rcy, radius,
          x, y,
          targets: collectViewportTargets(rcx, rcy, radius),
          issuedTick: sim.tick,
        });
      };
      for (const v of world.victims) {
        if (v.detected || v.extracted || v.decay <= 0) continue;
        check('victim', v.id, v.x, v.y);
      }
      for (let i = 0; i < world.decoys.length; i++) {
        const d = world.decoys[i];
        if (d.cleared) continue;
        check('decoy', i, d.x, d.y);
      }
    }
  }

  function collectViewportTargets(cx, cy, radius) {
    const out = [];
    for (const v of world.victims) {
      if (v.extracted) continue;
      if (Math.abs(v.x - cx) <= radius && Math.abs(v.y - cy) <= radius) {
        out.push({ kind: 'victim', id: v.id, x: v.x, y: v.y });
      }
    }
    world.decoys.forEach((d, i) => {
      if (Math.abs(d.x - cx) <= radius && Math.abs(d.y - cy) <= radius) {
        out.push({ kind: 'decoy', id: i, x: d.x, y: d.y });
      }
    });
    return out;
  }

  // Result from real visual inference: points in viewport-normalized [0,1000]
  // coords converted by caller into world cells before passing here.
  function applyPerception(perceptionId, result) {
    const i = sim.pendingPerception.findIndex(p => p.id === perceptionId);
    if (i < 0) return false;
    const p = sim.pendingPerception.splice(i, 1)[0];
    const matches = [];
    for (const pt of result.points ?? []) {
      let best = null, bestDist = Infinity;
      for (const t of p.targets) {
        const d = Math.hypot(pt.x - t.x, pt.y - t.y);
        if (d < bestDist) { bestDist = d; best = t; }
      }
      if (best && bestDist <= DETECT_TOLERANCE) {
        matches.push({ target: best, dist: bestDist, label: pt.label ?? '' });
      } else if (best) {
        matches.push({ target: null, dist: bestDist, label: pt.label ?? '', stray: true });
      }
    }
    const victimHit = matches.find(m => m.target && m.target.kind === 'victim');
    const decoyHit = matches.find(m => m.target && m.target.kind === 'decoy');
    const record = { ...p, matches, victimHit: !!victimHit, decoyHit: !!decoyHit, resolvedTick: sim.tick };
    sim.perceptionResults.push(record);

    if (victimHit) {
      const v = world.victims[victimHit.target.id];
      if (!v.detected) {
        v.detected = true;
        emit('detection', { victim: v.id, robot: p.robotId, by: result.source ?? 'ai' });
      }
    } else {
      sim.cooldowns.set(p.targetKey, sim.tick + PERCEPTION_COOLDOWN_TICKS);
    }
    if (decoyHit) {
      const d = world.decoys[decoyHit.target.id];
      if (!d.cleared) {
        d.cleared = true;
        emit('false_alarm', { decoy: decoyHit.target.id, robot: p.robotId });
      }
    }
    if (!victimHit && result.noSurvivor) {
      // Model looked and saw nothing: longer cooldown, honest negative.
      sim.cooldowns.set(p.targetKey, sim.tick + PERCEPTION_COOLDOWN_TICKS * 2);
    }
    return true;
  }

  function expirePerception() {
    // Drop requests pending too long (quota outage etc.): mark for retry.
    const stale = sim.pendingPerception.filter(p => sim.tick - p.issuedTick > 160);
    for (const p of stale) {
      sim.pendingPerception.splice(sim.pendingPerception.indexOf(p), 1);
      sim.cooldowns.set(p.targetKey, sim.tick + PERCEPTION_COOLDOWN_TICKS);
    }
  }

  // ---------- executive ----------

  function frontierCells(r, sector) {
    if (r.frontierCache && sim.tick - r.frontierCacheTick < 10) return r.frontierCache;
    const out = [];
    for (let y = 1; y < world.h - 1; y++) {
      for (let x = 1; x < world.w - 1; x++) {
        if (sector && (x < sector.x0 || x > sector.x1 || y < sector.y0 || y > sector.y1)) continue;
        if (!passableForExec(x, y)) continue;
        if (sim.fog[idx(x, y)] !== 1) continue;
        // frontier: explored cell adjacent to unexplored, LOS-open direction
        let touchesUnknown = false;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= world.w || ny >= world.h) continue;
          const t = tileAt(world, nx, ny);
          if ((t === TILE.FLOOR || t === TILE.ENTRY) && sim.fog[idx(nx, ny)] === 0) touchesUnknown = true;
        }
        if (touchesUnknown) out.push({ x, y });
      }
    }
    r.frontierCache = out;
    r.frontierCacheTick = sim.tick;
    return out;
  }

  function nearestGoal(r, cells) {
    let best = null, bestD = Infinity;
    const fx = Math.floor(r.x), fy = Math.floor(r.y);
    for (const c of cells) {
      const d = Math.abs(c.x - fx) + Math.abs(c.y - fy);
      if (d < bestD) { bestD = d; best = c; }
    }
    return best;
  }

  function planPath(r, tx, ty) {
    const sx = Math.floor(r.x), sy = Math.floor(r.y);
    const path = astar(world.grid, world.w, world.h, sx, sy, tx, ty, passableForExec);
    if (!path || path.length < 2) { r.path = null; return false; }
    r.path = path.slice(1);
    r.pathIdx = 0;
    return true;
  }

  function stepMovement(r) {
    if (!r.path || r.pathIdx >= r.path.length) return;
    const target = r.path[r.pathIdx];
    const tx = target.x + 0.5, ty = target.y + 0.5;
    // hard blocked in reality? repath next exec tick
    const t = tileAt(world, target.x, target.y);
    if (t === TILE.WALL || t === TILE.DEBRIS) { r.path = null; return; }
    const speed = r.carrying != null ? r.speed * 0.65 : r.speed;
    const step = speed * tickSeconds;
    const dx = tx - r.x, dy = ty - r.y;
    const dist = Math.hypot(dx, dy);
    if (dist <= step) {
      r.x = tx; r.y = ty;
      r.cx = target.x; r.cy = target.y;
      r.pathIdx++;
      if (r.pathIdx >= r.path.length) r.path = null;
    } else {
      r.x += (dx / dist) * step;
      r.y += (dy / dist) * step;
    }
  }

  function executive(r) {
    if (r.action) return; // busy channeling
    const order = sim.orders[r.id] ?? { type: 'explore' };

    // Medic autonomous response: detected victim and no explicit non-rescue order.
    if (r.type === 'medic' && r.carrying == null && order.type === 'explore') {
      const v = world.victims.find(v => v.detected && !v.stabilized && !v.extracted && v.decay > 0);
      if (v) sim.orders[r.id] = { type: 'rescue', victimId: v.id, auto: true };
    }

    const o = sim.orders[r.id];
    if (o.type === 'hold') { r.path = null; return; }

    if (o.type === 'goto') {
      if (!r.path && !(Math.floor(r.x) === o.x && Math.floor(r.y) === o.y)) {
        if (sim.tick < r.nextReplanTick) return;
        r.nextReplanTick = sim.tick + 6;
        if (!planPath(r, o.x, o.y)) sim.orders[r.id] = { type: 'explore' };
      }
      return;
    }

    if (o.type === 'regroup') {
      if (!r.path && !(Math.floor(r.x) === world.entry.x && Math.floor(r.y) === world.entry.y)) {
        if (sim.tick >= r.nextReplanTick) {
          r.nextReplanTick = sim.tick + 6;
          planPath(r, world.entry.x, world.entry.y);
        }
      }
      if (!r.path && Math.floor(r.x) === world.entry.x && Math.floor(r.y) === world.entry.y) {
        sim.orders[r.id] = { type: 'hold' };
      }
      return;
    }

    if (o.type === 'clear' && r.type === 'heavy') {
      const target = nearestDebrisTo(r, o.x ?? Math.floor(r.x), o.y ?? Math.floor(r.y), o.radius ?? 14);
      if (!target) { sim.orders[r.id] = { type: 'explore' }; return; }
      const adj = adjacentFloor(target.x, target.y);
      if (!adj) { sim.orders[r.id] = { type: 'explore' }; return; }
      const near = Math.abs(Math.floor(r.x) - target.x) + Math.abs(Math.floor(r.y) - target.y) <= 1;
      if (near) {
        r.action = { type: 'clear', x: target.x, y: target.y };
        r.actionTicks = Math.ceil(CLEAR_SECONDS / tickSeconds);
        r.path = null;
        emit('clear_start', { robot: r.id, x: target.x, y: target.y });
      } else if (!r.path && sim.tick >= r.nextReplanTick) {
        r.nextReplanTick = sim.tick + 6;
        planPath(r, adj.x, adj.y);
      }
      return;
    }

    if (o.type === 'rescue' && r.type === 'medic') {
      const v = world.victims[o.victimId];
      if (!v || v.extracted || v.decay <= 0) { sim.orders[r.id] = { type: 'explore' }; return; }
      if (v.stabilized && r.carrying == null && Math.hypot(r.x - (v.x + 0.5), r.y - (v.y + 0.5)) < 1.2) {
        r.carrying = v.id;
        emit('pickup', { robot: r.id, victim: v.id });
      }
      if (r.carrying === v.id) {
        if (tileAt(world, Math.floor(r.x), Math.floor(r.y)) === TILE.ENTRY) {
          v.extracted = true;
          r.carrying = null;
          emit('extracted', { robot: r.id, victim: v.id });
          sim.orders[r.id] = { type: 'explore' };
          return;
        }
        if (!r.path && sim.tick >= r.nextReplanTick) {
          r.nextReplanTick = sim.tick + 6;
          planPath(r, world.entry.x, world.entry.y);
        }
        return;
      }
      const dist = Math.hypot(r.x - (v.x + 0.5), r.y - (v.y + 0.5));
      if (!v.stabilized) {
        if (dist < 1.4) {
          r.action = { type: 'stabilize', victimId: v.id };
          r.actionTicks = Math.ceil(STABILIZE_SECONDS / tickSeconds);
          r.path = null;
          emit('stabilize_start', { robot: r.id, victim: v.id });
        } else if (!r.path && sim.tick >= r.nextReplanTick) {
          r.nextReplanTick = sim.tick + 6;
          if (!planPath(r, v.x, v.y)) sim.orders[r.id] = { type: 'explore' };
        }
      } else if (!r.path && sim.tick >= r.nextReplanTick) {
        r.nextReplanTick = sim.tick + 6;
        planPath(r, v.x, v.y);
      }
      return;
    }

    // default: explore
    if (o.type === 'explore') {
      if (r.path) return;
      if (sim.tick < r.nextReplanTick) return;
      r.nextReplanTick = sim.tick + 6;
      const goals = frontierCells(r, o.sector);
      if (goals.length === 0) {
        if (o.sector) { sim.orders[r.id] = { type: 'explore' }; return; }
        r.state = 'idle';
        return;
      }
      const goal = nearestGoal(r, goals);
      if (goal) planPath(r, goal.x, goal.y);
    }
  }

  function nearestDebrisTo(r, x, y, radius) {
    let best = null, bestD = Infinity;
    for (let yy = Math.max(1, y - radius); yy < Math.min(world.h - 1, y + radius); yy++) {
      for (let xx = Math.max(1, x - radius); xx < Math.min(world.w - 1, x + radius); xx++) {
        if (tileAt(world, xx, yy) !== TILE.DEBRIS) continue;
        if (sim.fog[idx(xx, yy)] !== 1) continue;
        const d = Math.abs(xx - x) + Math.abs(yy - y);
        if (d < bestD) { bestD = d; best = { x: xx, y: yy }; }
      }
    }
    return best;
  }

  function adjacentFloor(x, y) {
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy;
      if (passable(nx, ny) || tileAt(world, nx, ny) === TILE.FLOOR) return { x: nx, y: ny };
    }
    return null;
  }

  function stepAction(r) {
    if (!r.action) return;
    r.actionTicks--;
    if (r.actionTicks > 0) return;
    const a = r.action;
    r.action = null;
    if (a.type === 'clear') {
      const i = idx(a.x, a.y);
      if (world.grid[i] === TILE.DEBRIS) {
        world.grid[i] = TILE.FLOOR;
        emit('cleared', { robot: r.id, x: a.x, y: a.y });
      }
      const o = sim.orders[r.id];
      if (o.type !== 'clear') sim.orders[r.id] = o;
    } else if (a.type === 'stabilize') {
      const v = world.victims[a.victimId];
      if (v && !v.stabilized) {
        v.stabilized = true;
        v.decay = Math.min(1, v.decay + 0.15);
        emit('stabilized', { robot: r.id, victim: v.id });
      }
    }
  }

  // ---------- aftershock ----------

  function fireAftershock(shock) {
    shock.fired = true;
    let placed = 0, guard = 0;
    let rngState = (world.seed + Math.floor(shock.atSecond * 131)) >>> 0;
    const rand = () => {
      rngState |= 0; rngState = (rngState + 0x6D2B79F5) | 0;
      let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    while (placed < shock.count && guard++ < 400) {
      const x = 2 + Math.floor(rand() * (world.w - 4));
      const y = 2 + Math.floor(rand() * (world.h - 4));
      if (tileAt(world, x, y) !== TILE.FLOOR) continue;
      if (tileAt(world, x, y) === TILE.ENTRY) continue;
      if (Math.abs(x - world.entry.x) + Math.abs(y - world.entry.y) < 6) continue;
      if (world.victims.some(v => !v.extracted && Math.abs(v.x - x) + Math.abs(v.y - y) < 2)) continue;
      if (robots.some(r => Math.floor(r.x) === x && Math.floor(r.y) === y)) continue;
      world.grid[idx(x, y)] = TILE.DEBRIS;
      placed++;
    }
    for (const r of robots) r.path = null; // force replan
    emit('aftershock', { placed });
  }

  // ---------- tick ----------

  function tick() {
    if (sim.finished) return [];
    sim.events = [];
    sim.tick++;
    sim.time += tickSeconds;
    sim.visible.fill(0);

    for (const shock of sim.aftershocks) {
      if (!shock.fired && sim.time >= shock.atSecond) fireAftershock(shock);
    }

    for (const v of world.victims) {
      if (!v.extracted && v.decay > 0 && !v.stabilized) {
        v.decay = Math.max(0, v.decay - decayPerSecond * tickSeconds);
        if (v.decay === 0) emit('victim_lost', { victim: v.id });
      }
    }

    for (const r of robots) {
      executive(r);
      stepAction(r);
      stepMovement(r);
      if (r.carrying != null) {
        const v = world.victims[r.carrying];
        v.x = Math.floor(r.x); v.y = Math.floor(r.y);
      }
      revealAround(r);
    }

    scanPerception();
    expirePerception();

    const unresolved = world.victims.filter(v => !v.extracted && v.decay > 0);
    if (unresolved.length === 0 || sim.time >= missionSeconds) {
      sim.finished = true;
      sim.metrics = computeMetrics();
      emit('mission_end', { metrics: sim.metrics });
    }
    return sim.events;
  }

  function computeMetrics() {
    const total = world.victims.length;
    const extracted = world.victims.filter(v => v.extracted).length;
    const lost = world.victims.filter(v => !v.extracted && v.decay <= 0).length;
    const detected = world.victims.filter(v => v.detected).length;
    let explored = 0, openTotal = 0;
    for (let i = 0; i < world.grid.length; i++) {
      const t = world.grid[i];
      if (t === TILE.FLOOR || t === TILE.ENTRY) {
        openTotal++;
        if (sim.fog[i] === 1) explored++;
      }
    }
    const hits = sim.perceptionResults.filter(p => p.victimHit).length;
    const decoyHits = sim.perceptionResults.filter(p => !p.victimHit && p.decoyHit).length;
    const misses = sim.perceptionResults.filter(p => !p.victimHit && !p.decoyHit).length;
    return {
      totalVictims: total, extracted, lost, detected,
      extractedPct: total ? extracted / total : 0,
      exploredPct: openTotal ? explored / openTotal : 0,
      missionSeconds: Math.round(sim.time),
      perception: { attempts: sim.perceptionResults.length, hits, falseAlarms: decoyHits, misses },
    };
  }

  return {
    world, robots, sim,
    tick, setOrder, applyPerception,
    get finished() { return sim.finished; },
    get pendingPerception() { return sim.pendingPerception; },
    get metrics() { return sim.metrics; },
    snapshot() {
      return {
        tick: sim.tick, time: sim.time,
        robots: robots.map(r => ({ id: r.id, type: r.type, x: r.x, y: r.y, state: r.action?.type ?? (r.path ? 'moving' : 'idle'), carrying: r.carrying })),
        victims: world.victims.map(v => ({ id: v.id, detected: v.detected, stabilized: v.stabilized, extracted: v.extracted, decay: v.decay })),
      };
    },
  };
}
