// Smoke test: engine runs, fog expands, perception flow rescues a victim.
import { test } from 'node:test';
import assert from 'node:assert';
import { generateWorld, TILE } from '../src/engine/world.js';
import { createSim } from '../src/engine/sim.js';

test('world generation produces reachable victims', () => {
  for (const seed of [1, 2, 3, 42, 777]) {
    const w = generateWorld(seed);
    assert.ok(w.victims.length >= 3, `seed ${seed} victims`);
    assert.ok(w.decoys.length >= 1, `seed ${seed} decoys`);
  }
});

test('sim ticks and fog expands', () => {
  const w = generateWorld(42);
  const game = createSim(w);
  let explored0 = 0;
  for (const v of game.sim.fog) explored0 += v;
  for (let i = 0; i < 100; i++) game.tick();
  let explored1 = 0;
  for (const v of game.sim.fog) explored1 += v;
  assert.ok(explored1 > explored0, 'fog should expand as robots explore');
});

test('reported detection near victim triggers rescue chain', () => {
  const w = generateWorld(7);
  const game = createSim(w);
  let ticks = 0;
  const maxTicks = 4000;
  const reported = new Set();
  while (!game.finished && ticks++ < maxTicks) {
    game.tick();
    // oracle: report exact positions of victims in line of sight of any robot
    for (const v of w.victims) {
      if (v.detected || v.extracted || reported.has(v.id)) continue;
      for (const r of game.robots) {
        const dx = v.x - Math.floor(r.x), dy = v.y - Math.floor(r.y);
        if (dx * dx + dy * dy <= r.sensor * r.sensor) {
          game.reportDetection(v.x + 0.5, v.y + 0.5, 0.95, r.id);
          reported.add(v.id);
          break;
        }
      }
    }
  }
  const m = game.metrics;
  assert.ok(m, 'mission should finish within tick budget');
  assert.ok(m.extracted >= 1, `expected at least one extraction, got ${JSON.stringify(m)}`);
  assert.ok(m.perception.hits >= 1, 'detection hits recorded');
});

test('detection far from any victim spawns a suspected contact', () => {
  const w = generateWorld(11);
  const game = createSim(w);
  game.tick();
  const out = game.reportDetection(30.5, 30.5, 0.8, 'scout');
  assert.strictEqual(out.outcome, 'ghost');
  assert.strictEqual(game.sim.contacts.length, 1);
  const detected = game.world.victims.filter(v => v.detected).length;
  assert.strictEqual(detected, 0, 'ghost must not detect a victim');
});

test('medic investigates ghost and clears it as false alarm', () => {
  const w = generateWorld(11);
  const game = createSim(w);
  for (let i = 0; i < 5; i++) game.tick();
  const out = game.reportDetection(30.5, 30.5, 0.8, 'scout');
  assert.strictEqual(out.outcome, 'ghost');
  let ticks = 0;
  while (ticks++ < 3000 && game.sim.contacts[0].state === 'suspected') {
    game.tick();
  }
  const c = game.sim.contacts[0];
  assert.ok(['cleared', 'unreachable'].includes(c.state), `contact resolved, got ${c.state}`);
  if (c.state === 'cleared') {
    assert.ok(game.sim.log.some(e => e.type === 'false_alarm'), 'false alarm event emitted');
  }
});
