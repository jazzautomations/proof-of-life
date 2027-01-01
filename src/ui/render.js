// Tactical map renderer: blueprint-in-the-dark aesthetic with fog of war.
import { TILE, tileAt } from '../engine/world.js';
import { ROBOT_TYPES } from '../engine/sim.js';

export function createMapRenderer(canvas) {
  const ctx = canvas.getContext('2d');

  function render(game, timeMs, anomalies = []) {
    const world = game.world;
    const sim = game.sim;
    const W = world.w, H = world.h;
    const cw = canvas.width / W;
    const ch = canvas.height / H;
    const t = timeMs / 1000;

    ctx.fillStyle = '#04060a';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const fog = sim.fog[i];
        if (fog === 0) continue;
        const vis = sim.visible[i];
        const tile = tileAt(world, x, y);
        const px = x * cw, py = y * ch;

        if (tile === TILE.WALL) {
          ctx.fillStyle = vis ? '#2e3d52' : '#1a2333';
          ctx.fillRect(px, py, cw, ch);
        } else if (tile === TILE.DEBRIS) {
          ctx.fillStyle = vis ? '#4a3826' : '#2c2117';
          ctx.fillRect(px, py, cw, ch);
          if (vis) {
            ctx.fillStyle = '#6b5232';
            ctx.fillRect(px + cw * 0.2, py + ch * 0.2, cw * 0.25, ch * 0.25);
            ctx.fillRect(px + cw * 0.55, py + ch * 0.5, cw * 0.3, ch * 0.3);
          }
        } else if (tile === TILE.ENTRY) {
          ctx.fillStyle = vis ? 'rgba(38,80,64,0.9)' : 'rgba(24,50,42,0.8)';
          ctx.fillRect(px, py, cw, ch);
        } else {
          ctx.fillStyle = vis ? '#101823' : '#0a0f18';
          ctx.fillRect(px, py, cw, ch);
          if (vis && (x + y) % 2 === 0) {
            ctx.fillStyle = 'rgba(255,255,255,0.012)';
            ctx.fillRect(px, py, cw, ch);
          }
        }
      }
    }

    // grid lines on visible area
    ctx.strokeStyle = 'rgba(90,140,200,0.05)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= W; x += 4) { ctx.moveTo(x * cw, 0); ctx.lineTo(x * cw, canvas.height); }
    for (let y = 0; y <= H; y += 4) { ctx.moveTo(0, y * ch); ctx.lineTo(canvas.width, y * ch); }
    ctx.stroke();

    // sensor radius rings
    for (const r of game.robots) {
      const spec = ROBOT_TYPES[r.type];
      ctx.strokeStyle = spec.color + '22';
      ctx.beginPath();
      ctx.arc(r.x * cw, r.y * ch, r.sensor * cw, 0, Math.PI * 2);
      ctx.stroke();
    }

    // heat anomalies: uncertain signatures the classifier rejected but
    // could not rule out. pulsing amber diamonds, invite investigation.
    for (const a of anomalies) {
      if (sim.fog[Math.floor(a.y) * W + Math.floor(a.x)] !== 1) continue;
      const px = a.x * cw, py = a.y * ch;
      const pulse = 0.5 + Math.sin(t * 3 + a.x) * 0.5;
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(Math.PI / 4);
      ctx.strokeStyle = `rgba(255,190,80,${0.35 + pulse * 0.45})`;
      ctx.lineWidth = 1.5;
      const sz = cw * (0.5 + pulse * 0.2);
      ctx.strokeRect(-sz / 2, -sz / 2, sz, sz);
      ctx.restore();
    }

    // suspected contacts: reported as human, awaiting investigation
    for (const c of sim.contacts ?? []) {
      if (c.state !== 'suspected') continue;
      const px = (c.x + 0.5) * cw, py = (c.y + 0.5) * ch;
      const pulse = 0.6 + Math.sin(t * 5 + c.id) * 0.4;
      ctx.strokeStyle = `rgba(255,230,120,${0.4 + pulse * 0.5})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(px, py, cw * 0.8, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = `rgba(255,230,120,0.9)`;
      ctx.font = `bold ${Math.max(8, cw * 0.7)}px monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('?', px, py);
    }

    // victims: only detected ones appear on tactical map
    for (const v of world.victims) {
      if (!v.detected || v.extracted) continue;
      const px = (v.x + 0.5) * cw, py = (v.y + 0.5) * ch;
      const pulse = 0.6 + Math.sin(t * 4 + v.id) * 0.4;
      const color = v.stabilized ? '94,230,168' : '255,80,80';
      ctx.fillStyle = `rgba(${color},${0.5 + pulse * 0.5})`;
      ctx.beginPath();
      ctx.arc(px, py, cw * 0.55 + pulse * cw * 0.15, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.fillRect(px - 1, py - cw * 0.7, 2, ch * 1.4);
      ctx.fillRect(px - cw * 0.7, py - 1, cw * 1.4, 2);
    }

    // robots
    for (const r of game.robots) {
      const spec = ROBOT_TYPES[r.type];
      const px = r.x * cw, py = r.y * ch;
      // path trail
      if (r.path) {
        ctx.strokeStyle = spec.color + '44';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(px, py);
        for (let i = r.pathIdx; i < r.path.length; i++) {
          ctx.lineTo((r.path[i].x + 0.5) * cw, (r.path[i].y + 0.5) * ch);
        }
        ctx.stroke();
      }
      ctx.fillStyle = spec.color;
      ctx.beginPath();
      ctx.arc(px, py, cw * 0.62, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#04060a';
      ctx.font = `bold ${Math.max(8, cw * 0.8)}px monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(spec.label[0], px, py + 0.5);
      if (r.action) {
        ctx.strokeStyle = '#ffffffaa';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(px, py, cw * 0.9, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * (1 - r.actionTicks / 30));
        ctx.stroke();
      }
    }

    // scanline sweep
    const sweepY = (t * 30) % (canvas.height + 100) - 50;
    const grad = ctx.createLinearGradient(0, sweepY - 30, 0, sweepY + 30);
    grad.addColorStop(0, 'rgba(80,160,255,0)');
    grad.addColorStop(0.5, 'rgba(80,160,255,0.03)');
    grad.addColorStop(1, 'rgba(80,160,255,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, sweepY - 30, canvas.width, 60);
  }

  return { render };
}
