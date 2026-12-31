// Headless benchmark: honest AI perception pipeline vs oracle reference.
// Same engine, same seeds. Oracle auto-detects any victim in line of sight
// (perfect perception upper bound). AI runs the real pipeline end to end:
// pixel blob detection, zoomed crops, Decision 2 classification, and pays
// the cost of its own false positives inside the mission.
import { generateWorld } from '../src/engine/world.js';
import { createSim } from '../src/engine/sim.js';
import { createPerceptionLoop } from '../src/engine/perceptionloop.js';
import { encodePng } from '../src/engine/softrender.js';
import { classifyBlob } from '../serverlib/gemini.js';
import { lineOfSight } from '../src/engine/pathfind.js';
import { TILE, tileAt } from '../src/engine/world.js';
import { writeFileSync } from 'node:fs';

if (!process.env.GEMINI_API_KEY) { console.error('GEMINI_API_KEY required'); process.exit(1); }

const seeds = process.argv[2] ? process.argv[2].split(',').map(Number) : [7];
const MAX_TICKS = 2400;

function blockedForLos(world) {
  return (x, y) => {
    const t = tileAt(world, x, y);
    return t === TILE.WALL || t === TILE.DEBRIS || t === TILE.VOID;
  };
}

async function runOracle(seed) {
  const world = generateWorld(seed);
  const game = createSim(world);
  const blocked = blockedForLos(world);
  const detectTimes = {};
  let ticks = 0;
  while (!game.finished && ticks < MAX_TICKS) {
    game.tick();
    for (const v of world.victims) {
      if (v.detected || v.extracted || v.decay <= 0) continue;
      for (const r of game.robots) {
        const dx = v.x - Math.floor(r.x), dy = v.y - Math.floor(r.y);
        if (dx * dx + dy * dy > r.sensor * r.sensor) continue;
        if (!lineOfSight(Math.floor(r.x), Math.floor(r.y), v.x, v.y, blocked)) continue;
        game.reportDetection(v.x + 0.5, v.y + 0.5, 1.0, r.id);
        detectTimes[v.id] = Math.round(game.sim.time);
        break;
      }
    }
    ticks++;
  }
  return { mode: 'oracle', seed, ticks, detectTimes, metrics: game.metrics, calls: 0 };
}

async function runAI(seed) {
  const world = generateWorld(seed);
  const game = createSim(world);
  const events = [];
  const loop = createPerceptionLoop({
    sim: game, world,
    classify: async (imageBase64) => classifyBlob({ imageBase64 }),
    encodeFrame: async (f) => (await encodePng(f.width, f.height, f.data)).toString('base64'),
    onEvent: (e) => events.push(e),
  });
  let ticks = 0;
  while (!game.finished && ticks < MAX_TICKS) {
    game.tick();
    loop.tick();
    await loop.pump();
    ticks++;
  }
  // drain any queued classifications for complete stats
  while (loop.pending() > 0) await loop.pump();
  const detEvents = game.sim.log.filter(e => e.type === 'detection');
  return {
    mode: 'ai', seed, ticks,
    detectTimes: Object.fromEntries(detEvents.map(e => [e.victim, Math.round(e.time)])),
    metrics: game.metrics,
    calls: loop.stats.classifyCalls,
    loopStats: loop.stats,
    classifyEvents: events.filter(e => e.type !== 'classify_error').map(e => ({ t: e.type, p: +e.pYes?.toFixed(2) })),
  };
}

const out = [];
for (const seed of seeds) {
  const oracle = await runOracle(seed);
  console.log(`seed ${seed} oracle: extracted ${oracle.metrics.extracted}/${oracle.metrics.totalVictims}, detected ${oracle.metrics.detected}, explored ${Math.round(oracle.metrics.exploredPct * 100)}%`);
  out.push(oracle);
  const ai = await runAI(seed);
  console.log(`seed ${seed} ai: extracted ${ai.metrics.extracted}/${ai.metrics.totalVictims}, detected ${ai.metrics.detected}, falseAlarms ${ai.metrics.perception.falseAlarms}, classifyCalls ${ai.calls}`);
  out.push(ai);
}
writeFileSync(new URL('./results.json', import.meta.url), JSON.stringify(out, null, 2));
console.log('results written to bench/results.json');
