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

test('perception confirmation detects victim and medic rescues', () => {
  const w = generateWorld(7);
  const game = createSim(w);
  let ticks = 0;
  const maxTicks = 4000;
  while (!game.finished && ticks++ < maxTicks) {
    game.tick();
    // auto-confirm all perception at victim position (perfect perception oracle)
    for (const p of [...game.pendingPerception]) {
      game.applyPerception(p.id, {
        points: p.targets.filter(t => t.kind === 'victim').map(t => ({ x: t.x, y: t.y, label: 'survivor' })),
        source: 'oracle',
      });
    }
  }
  const m = game.metrics;
  assert.ok(m, 'mission should finish within tick budget');
  assert.ok(m.extracted >= 1, `expected at least one extraction, got ${JSON.stringify(m)}`);
  assert.ok(m.perception.hits >= 1, 'perception hits recorded');
});

test('negative perception does not detect', () => {
  const w = generateWorld(11);
  const game = createSim(w);
  for (let i = 0; i < 300; i++) {
    game.tick();
    for (const p of [...game.pendingPerception]) {
      game.applyPerception(p.id, { points: [], noSurvivor: true, source: 'oracle' });
    }
  }
  assert.strictEqual(game.metrics, null);
  const detected = game.world.victims.filter(v => v.detected).length;
  assert.strictEqual(detected, 0, 'no victim should be detected when perception says nothing');
});
