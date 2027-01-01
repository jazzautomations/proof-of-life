// Honest machine perception loop, shared by browser play and headless bench.
// Pipeline per scan: render camera frame, extract hot blobs from pixels with
// classical CV, crop a closeup for each new blob, classify with a vision
// model, and report positive classifications to the sim. Nothing here reads
// victim or decoy ground truth: positions come from rendered pixels only.
import { renderViewport } from './softrender.js';
import { detectBlobs, blobToCell } from './blobdetect.js';

const DEDUPE_RADIUS = 2.6;      // cells: blobs this close to a cached verdict are the same source
const NEGATIVE_TTL = 900;       // ticks before a negative verdict may be retried
const SCAN_MOVE_TICKS = 26;     // stationary robots rescan at this cadence
const CLOSEUP_RADIUS = 2;       // cells around blob in the zoomed crop
const CLOSEUP_CELL_PX = 30;     // 150px closeup image
const SCAN_CELL_PX = 16;

export function createPerceptionLoop({ sim, world, classify, encodeFrame, onEvent, threshold = 0.7 }) {
  const cache = [];             // { x, y, positive, tick }
  const scanState = new Map();  // robotId -> { cx, cy, lastTick }
  const queue = [];             // pending blob crops to classify
  let busy = 0;
  const stats = { scans: 0, blobs: 0, classifyCalls: 0, positives: 0, negatives: 0, errors: 0 };

  function isCached(x, y) {
    return cache.some(c => {
      if (Math.hypot(c.x - x, c.y - y) > DEDUPE_RADIUS) return false;
      if (c.positive) return true;
      return sim.sim.tick - c.tick < NEGATIVE_TTL;
    });
  }

  function robotDueScan(r) {
    const st = scanState.get(r.id);
    const cx = Math.floor(r.x), cy = Math.floor(r.y);
    if (!st) return true;
    if (st.cx !== cx || st.cy !== cy) return true;
    return sim.sim.tick - st.lastTick >= SCAN_MOVE_TICKS;
  }

  function scanRobot(r) {
    const cx = Math.floor(r.x), cy = Math.floor(r.y);
    scanState.set(r.id, { cx, cy, lastTick: sim.sim.tick });
    const radius = r.sensor + 1;
    const frame = renderViewport(world, cx, cy, radius, SCAN_CELL_PX, sim.sim.tick);
    stats.scans++;
    const blobs = detectBlobs(frame);
    let queued = 0;
    for (const b of blobs) {
      const cell = blobToCell(b, cx, cy, radius, SCAN_CELL_PX);
      if (isCached(cell.x, cell.y)) continue;
      // zoom the camera onto the heat source: crop centered on the blob
      const bx = Math.max(1, Math.min(world.w - 2, Math.round(cell.x)));
      const by = Math.max(1, Math.min(world.h - 2, Math.round(cell.y)));
      const crop = renderViewport(world, bx, by, CLOSEUP_RADIUS, CLOSEUP_CELL_PX, sim.sim.tick);
      queue.push({ x: cell.x, y: cell.y, crop, robotId: r.id, mass: b.mass, size: b.size });
      queued++;
    }
    if (blobs.length > 0) stats.blobs += blobs.length;
    return queued;
  }

  async function pump() {
    if (busy >= 1 || queue.length === 0) return;
    const job = queue.shift();
    busy++;
    stats.classifyCalls++;
    try {
      const imageBase64 = await encodeFrame(job.crop);
      const out = await classify(imageBase64);
      const positive = out.pYes >= threshold;
      cache.push({ x: job.x, y: job.y, positive, tick: sim.sim.tick, pYes: out.pYes });
      if (positive) {
        stats.positives++;
        // refine position: re-detect the heat centroid in the zoomed closeup,
        // which has much finer resolution than the scan frame
        const cxr = Math.max(1, Math.min(world.w - 2, Math.round(job.x)));
        const cyr = Math.max(1, Math.min(world.h - 2, Math.round(job.y)));
        const inner = detectBlobs(job.crop);
        let rx = job.x, ry = job.y;
        if (inner.length > 0) {
          const best = inner[0];
          const x0 = cxr - CLOSEUP_RADIUS, y0 = cyr - CLOSEUP_RADIUS;
          rx = x0 + best.px / CLOSEUP_CELL_PX;
          ry = y0 + best.py / CLOSEUP_CELL_PX;
        }
        sim.reportDetection(rx, ry, out.pYes, job.robotId);
      } else {
        stats.negatives++;
      }
      onEvent?.({
        type: positive ? 'classify_positive' : 'classify_negative',
        x: job.x, y: job.y, pYes: out.pYes, confidence: out.confidence,
        robotId: job.robotId, tick: sim.sim.tick,
      });
    } catch (e) {
      stats.errors++;
      // transient failure: allow retry by not caching, but drop this crop
      onEvent?.({ type: 'classify_error', error: String(e).slice(0, 120), tick: sim.sim.tick });
    } finally {
      busy--;
    }
  }

  function invalidateNear(x, y, radius) {
    // debris cleared near a cached negative: the signature may have changed,
    // allow rescan. physically this is heat diffusion paths opening up.
    for (let i = cache.length - 1; i >= 0; i--) {
      const c = cache[i];
      if (!c.positive && Math.abs(c.x - x) + Math.abs(c.y - y) <= radius) {
        cache.splice(i, 1);
      }
    }
  }

  function getAnomalies() {
    // uncertain heat sources: rejected as human but not confidently enough
    // to ignore. these are where commanders should look harder.
    return cache
      .filter(c => !c.positive && c.pYes >= 0.12 && sim.sim.tick - c.tick < NEGATIVE_TTL)
      .map(c => ({ x: c.x, y: c.y, pYes: c.pYes, tick: c.tick }));
  }

  return {
    stats, queue, getAnomalies,
    tick(events = []) {
      for (const e of events) {
        if (e.type === 'cleared') invalidateNear(e.x, e.y, 4);
      }
      for (const r of sim.robots) {
        if (robotDueScan(r)) scanRobot(r);
      }
    },
    pump,
    pending() { return queue.length + busy; },
    cacheSize() { return cache.length; },
    // exposed for benchmark analysis: verdict cache with positions
    _cache: cache,
  };
}
