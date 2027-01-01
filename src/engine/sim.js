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
const INVESTIGATE_SECONDS = 2.5;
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
    contacts: [],                                  // suspected contacts (possible false positives)
    detectionLog: [],                              // every reported detection with outcome
    events: [],                                    // per-tick events for fx/log
    log: [],
    aftershocks: opts.aftershocks ?? defaultAftershocks(world),
    metrics: null,
    seqContact: 1,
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
  // The sim never sees classifier internals. The outer layer renders camera
  // frames, detects heat blobs in pixels and classifies them with a vision
  // model. Positive classifications arrive here as reported detections.
  // The sim scores them against ground truth: near a real victim means a
  // confirmed detection, anywhere else spawns a suspected contact that will
  // cost real robot time to investigate. That cost is the price of false
  // positives, exactly like field SAR.

  function reportDetection(x, y, confidence, robotId) {
    let best = null, bestDist = Infinity;
    for (const v of world.victims) {
      if (v.extracted || v.decay <= 0) continue;
      const d = Math.hypot(x - (v.x + 0.5), y - (v.y + 0.5));
      if (d < bestDist) { bestDist = d; best = v; }
    }
    const record = { x, y, confidence, robotId, tick: sim.tick };
    if (best && bestDist <= DETECT_TOLERANCE) {
      if (best.detected) {
        // heat matches a victim we already track: reconfirmation, no cost
        record.outcome = 'reconfirm';
        record.victimId = best.id;
        sim.detectionLog.push(record);
        return { outcome: 'reconfirm', victimId: best.id };
      }
      best.detected = true;
      record.outcome = 'victim';
      record.victimId = best.id;
      sim.detectionLog.push(record);
      emit('detection', { victim: best.id, robot: robotId, confidence: +confidence.toFixed(2), dist: +bestDist.toFixed(2) });
      return { outcome: 'victim', victimId: best.id };
    }
    // no real victim there: suspected contact, a false positive with teeth
    const contact = {
      id: sim.seqContact++,
      x: Math.max(1, Math.min(world.w - 2, Math.round(x))),
      y: Math.max(1, Math.min(world.h - 2, Math.round(y))),
      state: 'suspected', confidence,
    };
    sim.contacts.push(contact);
    record.outcome = 'ghost';
    record.contactId = contact.id;
    sim.detectionLog.push(record);
    emit('suspect', { contact: contact.id, robot: robotId, x: contact.x, y: contact.y, confidence: +confidence.toFixed(2) });
    return { outcome: 'ghost', contactId: contact.id };
  }

  function nearestContact(r) {
    let best = null, bestD = Infinity;
    for (const c of sim.contacts) {
      if (c.state !== 'suspected') continue;
      const d = Math.abs(c.x - Math.floor(r.x)) + Math.abs(c.y - Math.floor(r.y));
      if (d < bestD) { bestD = d; best = c; }
    }
    return best;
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
      else {
        const c = nearestContact(r);
        if (c) sim.orders[r.id] = { type: 'investigate', contactId: c.id, auto: true };
      }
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

    if (o.type === 'investigate' && r.type === 'medic') {
      const c = sim.contacts.find(cc => cc.id === o.contactId);
      if (!c || c.state !== 'suspected') { sim.orders[r.id] = { type: 'explore' }; return; }
      const dist = Math.hypot(r.x - (c.x + 0.5), r.y - (c.y + 0.5));
      if (dist < 1.4) {
        r.action = { type: 'investigate', contactId: c.id };
        r.actionTicks = Math.ceil(INVESTIGATE_SECONDS / tickSeconds);
        r.path = null;
        emit('investigate_start', { robot: r.id, contact: c.id });
      } else if (!r.path && sim.tick >= r.nextReplanTick) {
        r.nextReplanTick = sim.tick + 6;
        if (!planPath(r, c.x, c.y)) {
          c.state = 'unreachable';
          emit('investigate_failed', { robot: r.id, contact: c.id });
          sim.orders[r.id] = { type: 'explore' };
        }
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
        for (const v of world.victims) {
          if (v.extracted || !(v.occlusion > 0)) continue;
          if (Math.abs(v.x - a.x) + Math.abs(v.y - a.y) <= 3) {
            v.occlusion = Math.max(0, v.occlusion - 0.45);
            emit('occlusion_reduced', { victim: v.id, occlusion: +v.occlusion.toFixed(2) });
          }
        }
      }
      const o = sim.orders[r.id];
      if (o.type !== 'clear') sim.orders[r.id] = o;
    } else if (a.type === 'investigate') {
      const c = sim.contacts.find(cc => cc.id === a.contactId);
      if (c && c.state === 'suspected') {
        c.state = 'cleared';
        emit('false_alarm', { robot: r.id, contact: c.id, x: c.x, y: c.y });
      }
      const o2 = sim.orders[r.id];
      if (o2.type === 'investigate') sim.orders[r.id] = { type: 'explore' };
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
    const reports = sim.detectionLog.length;
    const hits = sim.detectionLog.filter(p => p.outcome === 'victim').length;
    const ghosts = sim.detectionLog.filter(p => p.outcome === 'ghost').length;
    const ghostsCleared = sim.contacts.filter(c => c.state === 'cleared').length;
    return {
      totalVictims: total, extracted, lost, detected,
      extractedPct: total ? extracted / total : 0,
      exploredPct: openTotal ? explored / openTotal : 0,
      missionSeconds: Math.round(sim.time),
      perception: { attempts: reports, hits, falseAlarms: ghosts, ghostsCleared },
    };
  }

  return {
    world, robots, sim,
    tick, setOrder, reportDetection,
    get finished() { return sim.finished; },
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
