// Software pixel renderer for robot camera viewports. Produces identical
// frames in browser (ImageData) and Node (PNG encode) so perception input
// is the same in play and in benchmark.
import { TILE, tileAt } from './world.js';
import { lineOfSight } from './pathfind.js';

// Render a robot camera viewport into an RGBA Uint8Array.
// vx, vy: center cell. radius: cells visible in each direction.
// cellPx: pixels per cell. Returns { width, height, data }.
export function renderViewport(world, cx, cy, radius, cellPx = 16, timeTick = 0) {
  const cells = radius * 2 + 1;
  const W = cells * cellPx, H = cells * cellPx;
  const data = new Uint8Array(W * H * 4);
  const x0 = cx - radius, y0 = cy - radius;

  const noise = (x, y, seed) => {
    let h = (x * 374761393 + y * 668265263 + seed * 2246822519) >>> 0;
    h = (h ^ (h >>> 13)) * 1274126177 >>> 0;
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  };

  for (let py = 0; py < H; py++) {
    for (let px = 0; px < W; px++) {
      const gx = x0 + Math.floor(px / cellPx);
      const gy = y0 + Math.floor(py / cellPx);
      const t = tileAt(world, gx, gy);
      const lx = px % cellPx, ly = py % cellPx;
      let r = 8, g = 10, b = 14;

      if (t === TILE.WALL || t === TILE.VOID) {
        const v = noise(gx, gy, 7) * 12;
        r = 26 + v; g = 28 + v; b = 33 + v;
        if (lx === 0 || ly === 0) { r -= 8; g -= 8; b -= 8; }
      } else if (t === TILE.DEBRIS) {
        const v = noise(px, py, 13) * 30;
        r = 52 + v; g = 40 + v * 0.7; b = 28 + v * 0.5;
      } else {
        const v = noise(gx, gy, 3) * 8;
        r = 14 + v; g = 17 + v; b = 22 + v;
        if (lx === 0 || ly === 0) { r += 4; g += 5; b += 7; }
      }

      const i = (py * W + px) * 4;
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
    }
  }

  // thermal glow pass: victims and decoys radiate heat
  const addGlow = (wx, wy, heat, shape, occlusion, seed) => {
    const cxp = (wx - x0 + 0.5) * cellPx;
    const cyp = (wy - y0 + 0.5) * cellPx;
    const glowR = cellPx * (1.6 + heat * 1.2);
    const stretchX = shape === 'pipe' ? 2.2 : 1.0;
    const stretchY = shape === 'pipe' ? 0.45 : (shape === 'panel' ? 0.9 : 1.0);
    for (let py = Math.max(0, Math.floor(cyp - glowR * 1.5)); py < Math.min(H, cyp + glowR * 1.5); py++) {
      for (let px = Math.max(0, Math.floor(cxp - glowR * 1.8)); px < Math.min(W, cxp + glowR * 1.8); px++) {
        const dx = (px - cxp) / stretchX, dy = (py - cyp) / stretchY;
        const d = Math.sqrt(dx * dx + dy * dy) / glowR;
        if (d > 1) continue;
        let intensity = Math.exp(-d * d * 3.2) * heat;
        // human victims have a torso-like vertical mass with a hotter core.
        // burial destroys the sharp core first (heat diffuses through rubble)
        // while the wide diffuse halo survives longer. this is what makes
        // clearing debris reveal the human shape progressively.
        if (shape === 'victim') {
          const coreRaw = Math.exp(-((dx / (glowR * 0.35)) ** 2 + (dy / (glowR * 0.55)) ** 2) * 2.0);
          const haloK = 1 - occlusion * 0.55;
          const coreK = Math.pow(1 - occlusion, 1.6);
          intensity = intensity * 0.45 * haloK + coreRaw * heat * 0.8 * coreK;
        } else if (occlusion > 0) {
          intensity *= 1 - occlusion * 0.6;
        }
        if (occlusion > 0) {
          const tex = 0.85 + noise(Math.floor(px / 6), Math.floor(py / 6), seed) * 0.3;
          intensity *= tex;
        }
        if (intensity < 0.02) continue;
        const i = (py * W + px) * 4;
        const hr = 255, hg = 110 + heat * 60, hb = 30;
        data[i] = Math.min(255, data[i] + hr * intensity);
        data[i + 1] = Math.min(255, data[i + 1] + hg * intensity * 0.7);
        data[i + 2] = Math.min(255, data[i + 2] + hb * intensity * 0.4);
      }
    }
  };

  const blockedForLos = (x, y) => {
    const t = tileAt(world, x, y);
    return t === TILE.WALL || t === TILE.DEBRIS || t === TILE.VOID;
  };
  const visibleFromCam = (wx, wy) => lineOfSight(cx, cy, wx, wy, blockedForLos);

  for (const v of world.victims) {
    if (v.extracted) continue;
    if (v.stabilized) continue; // packaged in thermal wrap, heat shielded
    if (Math.abs(v.x - cx) <= radius && Math.abs(v.y - cy) <= radius) {
      if (!visibleFromCam(v.x, v.y)) continue;
      addGlow(v.x, v.y, v.heat * (v.decay * 0.7 + 0.3), 'victim', v.occlusion ?? 0, v.id * 31 + 5);
    }
  }
  world.decoys.forEach((d) => {
    if (Math.abs(d.x - cx) <= radius && Math.abs(d.y - cy) <= radius) {
      if (!visibleFromCam(d.x, d.y)) return;
      addGlow(d.x, d.y, d.heat, d.kind, false, d.x * 17 + d.y);
    }
  });

  // sensor grain + scanlines
  for (let py = 0; py < H; py++) {
    for (let px = 0; px < W; px++) {
      const i = (py * W + px) * 4;
      const g = (noise(px, py, timeTick % 97 + 1) - 0.5) * 14;
      data[i] = Math.max(0, Math.min(255, data[i] + g));
      data[i + 1] = Math.max(0, Math.min(255, data[i + 1] + g));
      data[i + 2] = Math.max(0, Math.min(255, data[i + 2] + g));
      if (py % 3 === 0) {
        data[i] *= 0.92; data[i + 1] *= 0.92; data[i + 2] *= 0.92;
      }
    }
  }

  return { width: W, height: H, data };
}

// Minimal PNG encoder (truecolor RGBA, no filter) using zlib deflate.
export async function encodePng(width, height, rgba) {
  const { deflateSync } = await import('node:zlib');
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4)
      .copy(raw, y * (width * 4 + 1) + 1);
  }
  const compressed = deflateSync(raw);
  const chunks = [];
  const crcTable = makeCrcTable();
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // color type RGBA
  chunks.push(chunk('IHDR', ihdr));
  chunks.push(chunk('IDAT', compressed));
  chunks.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat([sig, ...chunks]);
}

function makeCrcTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
}
