// PROOF OF LIFE browser client. The sim runs locally and deterministically;
// Gemini does perception, planning and judgment through the serverless proxy.
import { generateWorld } from './engine/world.js';
import { createSim, ROBOT_TYPES } from './engine/sim.js';
import { renderViewport } from './engine/softrender.js';
import { createPerceptionLoop } from './engine/perceptionloop.js';
import { createMapRenderer } from './ui/render.js';

const $ = (id) => document.getElementById(id);
const tactical = $('tactical');
const camera = $('camera');
const camCtx = camera.getContext('2d');

let game = null;
let perception = null;
let seed = Math.floor(Math.random() * 100000);
let selectedRobot = 'scout';
let reportRequested = false;
const mapRenderer = createMapRenderer(tactical);

function newMission() {
  const forced = new URLSearchParams(location.search).get('seed');
  let world = null;
  if (forced != null && generateWorld(Number(forced))) {
    seed = Number(forced);
    world = generateWorld(seed);
  }
  while (!world) {
    seed = Math.floor(Math.random() * 100000);
    world = generateWorld(seed);
  }
  game = createSim(world);
  perception = createPerceptionLoop({
    sim: game, world,
    classify: classifyRemote,
    encodeFrame: frameToPng,
    onEvent: onPerceptionEvent,
  });
  reportRequested = false;
  deepScansLeft = 3;
  $('ds-count').textContent = 3;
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
// Honest pipeline: classical blob detection on camera pixels proposes heat
// sources, Decision 2 classifies each zoomed crop as living human or not.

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

async function classifyRemote(imageBase64) {
  const res = await fetch('/api/classify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageBase64 }),
  });
  if (!res.ok) throw new Error('proxy ' + res.status);
  return await res.json();
}

function onPerceptionEvent(e) {
  if (e.type === 'classify_negative' && e.pYes >= 0.12) {
    logLine(`heat anomaly at ${Math.round(e.x)},${Math.round(e.y)}, signature unclear (p=${e.pYes.toFixed(2)}), consider clearing rubble nearby`, 'warn');
  }
  if (e.type === 'classify_positive') {
    $('perception-status').textContent = `heat source classified HUMAN p=${e.pYes.toFixed(2)}`;
  } else if (e.type === 'classify_negative') {
    $('perception-status').textContent = `heat source rejected, not human (p=${e.pYes.toFixed(2)})`;
  } else if (e.type === 'classify_error') {
    $('perception-status').textContent = 'perception uplink degraded';
  }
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
    if (e.type === 'detection') logLine(`SURVIVOR DETECTED by ${e.robot} (machine vision, p=${e.confidence ?? '?'})`, 'l-detection');
    else if (e.type === 'suspect') logLine(`heat source at ${e.x},${e.y} classified human (p=${e.confidence}), medic dispatching`, 'ai');
    else if (e.type === 'investigate_start') logLine(`medic investigating suspected contact`, 'ai');
    else if (e.type === 'investigate_failed') logLine(`suspected contact unreachable, written off`, 'warn');
    else if (e.type === 'false_alarm') logLine(`FALSE ALARM confirmed on site: heat source was not human`, 'warn');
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
let lastEvents = [];
let speed = 4;
window.setSpeed = (v) => { speed = v; };
function loop(ts) {
  if (!game) newMission();
  // sim runs at 4 ticks per real second per 1x speed (0.25 sim-seconds per tick)
  const interval = 250 / speed;
  if (ts - lastTick >= interval && !game.finished) {
    lastEvents = game.tick();
    lastTick = ts;
    drainEvents();
  }
  if (perception && game && !game.finished) {
    perception.tick(lastEvents);
    perception.pump();
  }
  mapRenderer.render(game, ts, perception ? perception.getAnomalies() : []);
  window.__pol = {
    time: game.sim.time, tick: game.sim.tick, finished: game.finished,
    percepStats: perception ? perception.stats : null,
    anomalies: perception ? perception.getAnomalies().length : 0,
    detections: game.sim.detectionLog.length,
    contacts: game.sim.contacts.length,
    victimsDetected: game.world.victims.filter(v => v.detected).length,
    victimsExtracted: game.world.victims.filter(v => v.extracted).length,
  };
  renderCamera();
  renderHud();
  requestAnimationFrame(loop);
}

$('new-mission').onclick = () => { seenEvents.clear(); newMission(); };
const speedBtn = $('speed');
if (speedBtn) {
  speedBtn.onclick = () => {
    speed = speed >= 4 ? 1 : speed * 2;
    speedBtn.textContent = speed + 'x';
  };
  speedBtn.textContent = speed + 'x';
}
$('send').onclick = () => { sendCommand($('command-input').value); $('command-input').value = ''; };
$('command-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { sendCommand($('command-input').value); $('command-input').value = ''; }
});
$('ptt').addEventListener('pointerdown', startPtt);
$('ptt').addEventListener('pointerup', stopPtt);
$('ptt').addEventListener('pointerleave', stopPtt);
$('close-report').onclick = () => $('report-modal').classList.add('hidden');

// ---------- deep scan: scarce ER 2 spatial analysis ----------
let deepScansLeft = 3;
$('deep-scan').onclick = async () => {
  if (!game || deepScansLeft <= 0) return;
  const r = game.robots.find(rb => rb.id === selectedRobot) ?? game.robots[0];
  const cx = Math.floor(r.x), cy = Math.floor(r.y);
  const radius = r.sensor + 1;
  deepScansLeft--;
  $('ds-count').textContent = deepScansLeft;
  logLine(`deep scan uplink requested on ${r.id} camera, ER 2 analyzing`, 'ai');
  try {
    const frame = renderViewport(game.world, cx, cy, radius, 16, game.sim.tick);
    const png = await frameToPng(frame);
    const res = await fetch('/api/perceive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageBase64: png }),
    });
    if (!res.ok) throw new Error('status ' + res.status);
    const out = await res.json();
    const cells = radius * 2 + 1;
    const x0 = cx - radius, y0 = cy - radius;
    if ((out.points ?? []).length === 0) {
      logLine(`deep scan complete: no signs of life in frame (${(out.latencyMs / 1000).toFixed(1)}s)`, 'warn');
    }
    for (const pt of out.points ?? []) {
      const wx = x0 + (pt.nx / 1000) * cells, wy = y0 + (pt.ny / 1000) * cells;
      logLine(`deep scan: ER 2 points at ${wx.toFixed(0)},${wy.toFixed(0)}: ${pt.label || 'possible survivor'}`, 'l-detection');
    }
  } catch (e) {
    logLine('deep scan uplink unavailable, quota or network exhausted', 'warn');
  }
};

requestAnimationFrame(loop);
