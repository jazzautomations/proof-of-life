// PROOF OF LIFE browser client. The sim runs locally and deterministically;
// Gemini does perception, planning and judgment through the serverless proxy.
import { generateWorld } from './engine/world.js';
import { createSim, ROBOT_TYPES } from './engine/sim.js';
import { renderViewport } from './engine/softrender.js';
import { createMapRenderer } from './ui/render.js';

const $ = (id) => document.getElementById(id);
const tactical = $('tactical');
const camera = $('camera');
const camCtx = camera.getContext('2d');

let game = null;
let seed = Math.floor(Math.random() * 100000);
let selectedRobot = 'scout';
let perceptionBusy = 0;
let reportRequested = false;
const mapRenderer = createMapRenderer(tactical);

function newMission() {
  seed = Math.floor(Math.random() * 100000);
  const world = generateWorld(seed);
  game = createSim(world);
  reportRequested = false;
  $('report-modal').classList.add('hidden');
  $('log').innerHTML = '';
  logLine(`mission started. building seed ${seed}. find the living.`, 'ai');
}

function logLine(text, cls = '') {
  const div = document.createElement('div');
  const mins = game ? fmtTime(game.sim.time) : '0:00';
  div.innerHTML = `<span class="l-time">[${mins}]</span><span class="${cls}">${escapeHtml(text)}</span>`;
  $('log').appendChild(div);
  $('log').scrollTop = $('log').scrollHeight;
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtTime(sec) {
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

// ---------- perception orchestration ----------
// For each pending perception event, render the exact viewport frame in
// software, send it to ER 2 through the proxy, and apply the honest result.

async function pumpPerception() {
  if (!game || perceptionBusy >= 1) return;
  const p = game.pendingPerception[0];
  if (!p) return;
  perceptionBusy++;
  try {
    const robot = game.robots.find(r => r.id === p.robotId);
    const frame = renderViewport(game.world, p.cx, p.cy, p.radius, 16, game.sim.tick);
    const png = await frameToPng(frame);
    const res = await fetch('/api/perceive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageBase64: png }),
    });
    if (!res.ok) throw new Error('proxy ' + res.status);
    const out = await res.json();
    // convert normalized viewport points to world cell coords
    const cells = p.radius * 2 + 1;
    const x0 = p.cx - p.radius, y0 = p.cy - p.radius;
    const points = (out.points ?? []).map(pt => ({
      x: x0 + (pt.nx / 1000) * cells,
      y: y0 + (pt.ny / 1000) * cells,
      label: pt.label,
    }));
    const had = game.pendingPerception.some(q => q.id === p.id);
    if (had) {
      game.applyPerception(p.id, { points, noSurvivor: points.length === 0, source: 'er2' });
      if (points.length > 0) {
        $('perception-status').textContent = `er2 saw ${points.length} candidate(s) in ${(out.latencyMs / 1000).toFixed(1)}s`;
      } else {
        $('perception-status').textContent = 'er2: no survivor in frame';
      }
    }
  } catch (e) {
    // quota or network trouble: expire this one so the sim retries later
    const idx = game.pendingPerception.findIndex(q => q.id === p.id);
    if (idx >= 0) game.pendingPerception.splice(idx, 1);
    $('perception-status').textContent = 'perception uplink degraded, retrying';
  } finally {
    perceptionBusy--;
  }
}

async function frameToPng(frame) {
  const c = document.createElement('canvas');
  c.width = frame.width; c.height = frame.height;
  const x = c.getContext('2d');
  const img = x.createImageData(frame.width, frame.height);
  img.data.set(frame.data);
  x.putImageData(img, 0, 0);
  const url = c.toDataURL('image/png');
  return url.split(',')[1];
}

// ---------- camera panel ----------

function renderCamera() {
  if (!game) return;
  const r = game.robots.find(rb => rb.id === selectedRobot) ?? game.robots[0];
  const cx = Math.floor(r.x), cy = Math.floor(r.y);
  const radius = Math.min(r.sensor, 7);
  const frame = renderViewport(game.world, cx, cy, radius, Math.floor(240 / (radius * 2 + 1)), game.sim.tick);
  const img = camCtx.createImageData(frame.width, frame.height);
  img.data.set(frame.data);
  // draw into offscreen-sized canvas via temp canvas then scale up
  const tmp = document.createElement('canvas');
  tmp.width = frame.width; tmp.height = frame.height;
  tmp.getContext('2d').putImageData(img, 0, 0);
  camCtx.imageSmoothingEnabled = false;
  camCtx.clearRect(0, 0, camera.width, camera.height);
  camCtx.drawImage(tmp, 0, 0, camera.width, camera.height);
  // crosshair
  camCtx.strokeStyle = 'rgba(255,255,255,0.15)';
  camCtx.beginPath();
  camCtx.moveTo(camera.width / 2, 0); camCtx.lineTo(camera.width / 2, camera.height);
  camCtx.moveTo(0, camera.height / 2); camCtx.lineTo(camera.width, camera.height / 2);
  camCtx.stroke();
  $('camera-label').textContent = `${r.id} cam`;
}

// ---------- HUD ----------

function renderHud() {
  if (!game) return;
  const remaining = Math.max(0, game.sim.missionSeconds - game.sim.time);
  $('clock').textContent = fmtTime(remaining);
  $('clock').style.color = remaining < 90 ? 'var(--bad)' : 'var(--warn)';

  const list = $('robot-list');
  list.innerHTML = '';
  for (const r of game.robots) {
    const spec = ROBOT_TYPES[r.type];
    const row = document.createElement('div');
    row.className = 'robot-row' + (r.id === selectedRobot ? ' selected' : '');
    const state = r.action?.type ?? (r.carrying != null ? 'carrying' : (r.path ? 'moving' : 'idle'));
    row.innerHTML = `<span class="rname" style="color:${spec.color}">${spec.label}</span><span class="rstate">${state}</span>`;
    row.onclick = () => { selectedRobot = r.id; };
    list.appendChild(row);
  }

  const vl = $('victim-list');
  const known = game.world.victims.filter(v => v.detected || v.extracted || v.decay <= 0);
  if (known.length === 0) {
    vl.textContent = 'unknown, search the building';
  } else {
    vl.innerHTML = '';
    for (const v of game.world.victims) {
      if (!v.detected && !v.extracted && v.decay > 0) continue;
      const row = document.createElement('div');
      const st = v.extracted ? 'extracted' : (v.decay <= 0 ? 'lost' : (v.stabilized ? 'stabilized' : 'critical'));
      row.className = 'victim-row ' + (v.extracted ? 'extracted' : (v.decay <= 0 ? 'lost' : ''));
      row.innerHTML = `<span>victim ${v.id + 1}</span><span class="vdecay">${st}${!v.extracted && v.decay > 0 ? ' ' + Math.round(v.decay * 100) + '%' : ''}</span>`;
      vl.appendChild(row);
    }
  }
}

// ---------- command pipeline ----------

function situationSummary() {
  const victims = game.world.victims
    .filter(v => v.detected && !v.extracted)
    .map(v => ({ id: v.id, x: v.x, y: v.y, stabilized: v.stabilized, decay: +v.decay.toFixed(2) }));
  return {
    map: { w: game.world.w, h: game.world.h },
    entry: game.world.entry,
    robots: game.robots.map(r => ({
      id: r.id, x: Math.floor(r.x), y: Math.floor(r.y),
      state: r.action?.type ?? (r.path ? 'moving' : 'idle'),
      order: game.sim.orders[r.id],
    })),
    detectedVictims: victims,
    elapsedSeconds: Math.round(game.sim.time),
  };
}

async function sendCommand(text) {
  if (!text.trim() || !game) return;
  logLine('commander: ' + text, '');
  $('send').disabled = true;
  try {
    const res = await fetch('/api/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: text, situation: situationSummary() }),
    });
    if (!res.ok) throw new Error('proxy ' + res.status);
    const out = await res.json();
    if (out.ack) logLine('team: ' + out.ack, 'ai');
    let applied = 0;
    for (const d of out.directives ?? []) {
      if (!d.robot || !d.type) continue;
      const order = { type: d.type };
      if (d.x != null) order.x = clamp(Math.round(d.x), 1, game.world.w - 2);
      if (d.y != null) order.y = clamp(Math.round(d.y), 1, game.world.h - 2);
      if (d.victimId != null) order.victimId = d.victimId;
      if (d.sector) order.sector = {
        x0: clamp(Math.round(d.sector.x0 ?? 1), 1, game.world.w - 2),
        y0: clamp(Math.round(d.sector.y0 ?? 1), 1, game.world.h - 2),
        x1: clamp(Math.round(d.sector.x1 ?? game.world.w - 2), 1, game.world.w - 2),
        y1: clamp(Math.round(d.sector.y1 ?? game.world.h - 2), 1, game.world.h - 2),
      };
      if (game.setOrder(d.robot, order)) applied++;
    }
    if (applied > 0) logLine(`directives applied to ${applied} robot(s)`, 'good');
    else logLine('no actionable directive, team keeps current orders', 'warn');
  } catch (e) {
    logLine('planner uplink failed, team keeps current orders', 'warn');
  } finally {
    $('send').disabled = false;
  }
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

// ---------- voice (push-to-talk) ----------

let mediaRecorder = null;
let audioChunks = [];

async function startPtt(e) {
  e.preventDefault();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    audioChunks = [];
    mediaRecorder = new MediaRecorder(stream, { mimeType: MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : undefined });
    mediaRecorder.ondataavailable = (ev) => audioChunks.push(ev.data);
    mediaRecorder.onstop = async () => {
      stream.getTracks().forEach(t => t.stop());
      const blob = new Blob(audioChunks, { type: mediaRecorder.mimeType || 'audio/webm' });
      const buf = await blob.arrayBuffer();
      const b64 = btoa(String.fromCharCode(...new Uint8Array(buf)));
      $('ptt').classList.remove('recording');
      $('ptt').textContent = '…';
      try {
        const res = await fetch('/api/transcribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ audioBase64: b64, mimeType: blob.type }),
        });
        const out = await res.json();
        if (out.text) {
          $('command-input').value = out.text;
          sendCommand(out.text);
        } else {
          logLine('transcription empty, try again or type', 'warn');
        }
      } catch {
        logLine('transcription uplink failed, type instead', 'warn');
      } finally {
        $('ptt').textContent = '🎙';
      }
    };
    mediaRecorder.start();
    $('ptt').classList.add('recording');
  } catch {
    logLine('microphone unavailable, type commands instead', 'warn');
  }
}

function stopPtt() {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop();
}

// ---------- events feed ----------

const seenEvents = new Set();
function drainEvents() {
  if (!game) return;
  for (const e of game.sim.log) {
    const key = `${e.tick}:${e.type}:${e.robot ?? ''}:${e.victim ?? ''}:${e.decoy ?? ''}`;
    if (seenEvents.has(key)) continue;
    seenEvents.add(key);
    if (e.type === 'detection') logLine(`SURVIVOR DETECTED by ${e.robot} (visual confirmation)`, 'l-detection');
    else if (e.type === 'false_alarm') logLine(`false alarm: heat source was not human`, 'warn');
    else if (e.type === 'stabilize_start') logLine(`medic stabilizing victim ${e.victim + 1}`, 'ai');
    else if (e.type === 'stabilized') logLine(`victim ${e.victim + 1} stabilized, extraction needed`, 'good');
    else if (e.type === 'pickup') logLine(`medic carrying victim ${e.victim + 1}`, 'ai');
    else if (e.type === 'extracted') logLine(`VICTIM ${e.victim + 1} EXTRACTED`, 'l-good');
    else if (e.type === 'aftershock') logLine(`AFTERSHOCK. structure shifted, routes may be blocked`, 'l-warn');
    else if (e.type === 'cleared') logLine(`heavy cleared debris at ${e.x},${e.y}`, '');
    else if (e.type === 'victim_lost') logLine(`victim ${e.victim + 1} lost. too late.`, 'l-detection');
    else if (e.type === 'mission_end') onMissionEnd();
  }
}

async function onMissionEnd() {
  if (reportRequested) return;
  reportRequested = true;
  const m = game.metrics;
  $('report-metrics').innerHTML = `
    <div class="metric"><div class="mval">${m.extracted}/${m.totalVictims}</div><div class="mlabel">EXTRACTED</div></div>
    <div class="metric"><div class="mval">${Math.round(m.exploredPct * 100)}%</div><div class="mlabel">AREA SEARCHED</div></div>
    <div class="metric"><div class="mval">${m.perception.hits}/${m.perception.attempts}</div><div class="mlabel">DETECTIONS</div></div>
    <div class="metric"><div class="mval">${m.perception.falseAlarms}</div><div class="mlabel">FALSE ALARMS</div></div>
    <div class="metric"><div class="mval">${fmtTime(m.missionSeconds)}</div><div class="mlabel">MISSION TIME</div></div>
    <div class="metric"><div class="mval">${m.lost}</div><div class="mlabel">LOST</div></div>`;
  $('report-text').textContent = 'generating after-action review...';
  $('report-modal').classList.remove('hidden');
  try {
    const res = await fetch('/api/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ metrics: m, events: game.sim.log.filter(e => e.type !== 'order') }),
    });
    const out = await res.json();
    $('report-text').textContent = out.report ?? 'report unavailable';
  } catch {
    $('report-text').textContent = 'after-action uplink failed. metrics above are deterministic ground truth.';
  }
}

// ---------- main loop ----------

let lastTick = 0;
function loop(ts) {
  if (!game) newMission();
  // sim runs at 4 ticks per real second (0.25 sim-seconds per tick = real time)
  if (ts - lastTick >= 250 && !game.finished) {
    game.tick();
    lastTick = ts;
    drainEvents();
  }
  pumpPerception();
  mapRenderer.render(game, ts);
  renderCamera();
  renderHud();
  requestAnimationFrame(loop);
}

$('new-mission').onclick = () => { seenEvents.clear(); newMission(); };
$('send').onclick = () => { sendCommand($('command-input').value); $('command-input').value = ''; };
$('command-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { sendCommand($('command-input').value); $('command-input').value = ''; }
});
$('ptt').addEventListener('pointerdown', startPtt);
$('ptt').addEventListener('pointerup', stopPtt);
$('ptt').addEventListener('pointerleave', stopPtt);
$('close-report').onclick = () => $('report-modal').classList.add('hidden');

requestAnimationFrame(loop);
