// Shared server-side Gemini logic. Used by the dev server and by the
// Vercel serverless functions. Key lives only on the server.
const BASE = 'https://generativelanguage.googleapis.com/v1beta';

export function getKey() {
  const k = process.env.GEMINI_API_KEY;
  if (!k) throw new Error('GEMINI_API_KEY not set');
  return k;
}

async function post(model, body, tries = 3) {
  let lastErr;
  for (let attempt = 0; attempt < tries; attempt++) {
    if (attempt > 0) {
      const wait = Math.min(8000, 500 * 2 ** attempt) * (0.7 + Math.random() * 0.6);
      await new Promise(r => setTimeout(r, wait));
    }
    const res = await fetch(`${BASE}/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': getKey() },
      body: JSON.stringify(body),
    });
    if (res.ok) return await res.json();
    const txt = await res.text();
    lastErr = new Error(`HTTP ${res.status}: ${txt.slice(0, 300)}`);
    lastErr.status = res.status;
    if (res.status !== 429 && res.status !== 503) break;
  }
  throw lastErr;
}

function textOf(data) {
  return (data.candidates?.[0]?.content?.parts ?? [])
    .filter(p => p.text).map(p => p.text).join('');
}

function extractJson(txt) {
  const start = txt.indexOf('[');
  const startObj = txt.indexOf('{');
  if (start === -1 && startObj === -1) return null;
  let s, e;
  if (start !== -1 && (startObj === -1 || start < startObj)) {
    s = start; e = txt.lastIndexOf(']') + 1;
  } else {
    s = startObj; e = txt.lastIndexOf('}') + 1;
  }
  if (e <= s) return null;
  try { return JSON.parse(txt.slice(s, e)); } catch { return null; }
}

// ---- perception: ER 2 looks at a thermal viewport frame ----

export async function perceive({ imageBase64 }) {
  const prompt = `You are the thermal camera analyzer of a search-and-rescue robot inside a collapsed building.
This image is a thermal camera frame. Living human survivors appear as warm orange-red glows with a humanoid vertical torso shape: a concentrated hot core that is taller than it is wide.
Other heat sources exist and must be ignored: broken pipes (thin horizontal elongated glows), electrical panels (weak diffuse square glows), and residual fire hotspots (weak diffuse round glows).
Point to any locations where you see evidence of a living human survivor. If none are visible, return an empty list.
The answer should follow the json format: [{"point": <point>, "label": <label>}, ...]. The points are in [y, x] format normalized to 0-1000.`;
  const t0 = Date.now();
  const data = await post('gemini-robotics-er-2-preview', {
    contents: [{ parts: [
      { inline_data: { mime_type: 'image/png', data: imageBase64 } },
      { text: prompt },
    ]}],
    generationConfig: { temperature: 0.1 },
  });
  const latencyMs = Date.now() - t0;
  const txt = textOf(data);
  const arr = extractJson(txt);
  const points = Array.isArray(arr) ? arr
    .filter(p => Array.isArray(p.point) && p.point.length === 2)
    .map(p => ({ ny: p.point[0], nx: p.point[1], label: String(p.label ?? '') })) : [];
  return { points, latencyMs, raw: txt.slice(0, 500) };
}

// ---- planning: Helium turns commander intent into structured directives ----

export async function plan({ command, situation }) {
  const prompt = `You are the tactical planner of a search-and-rescue robot team in a collapsed building.
The human commander gave this order: "${command}"

Current situation (JSON):
${JSON.stringify(situation)}

Robot capabilities:
- scout: fast, long-range sensors, explores. Cannot clear debris or carry victims.
- heavy: slow, can clear debris blocking corridors. Cannot detect far or carry.
- medic: medium speed, stabilizes and extracts detected victims.

Translate the commander's order into structured directives. Valid directive types:
- {"robot": "scout"|"heavy"|"medic", "type": "explore", "sector": {"x0":0,"y0":0,"x1":59,"y1":39}|null}
- {"robot": ..., "type": "goto", "x": <cell>, "y": <cell>}
- {"robot": "heavy", "type": "clear", "x": <cell>, "y": <cell>}
- {"robot": "medic", "type": "rescue", "victimId": <id>}
- {"robot": ..., "type": "hold"}
- {"robot": ..., "type": "regroup"}

Sectors use map grid coordinates: the map is 60 cells wide (x 0-59) and 40 tall (y 0-39). North/top means low y, south/bottom high y, west/left low x, east/right high x.
If the order mentions map regions, convert them to sensible sector bounds. Assign each mentioned robot at most one directive. Only include robots the order actually concerns. If the order is vague, choose the most reasonable interpretation.

Also write one short radio-style acknowledgment sentence (max 12 words) confirming what the team will do.

Return ONLY json: {"directives": [...], "ack": "..."}`;
  const data = await post('gemini-helium', {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.2, responseMimeType: 'application/json', thinkingConfig: { thinkingLevel: 'low' } },
  });
  const txt = textOf(data);
  let parsed = null;
  try { parsed = JSON.parse(txt); } catch { parsed = extractJson(txt); }
  if (!parsed || !Array.isArray(parsed.directives)) {
    return { directives: [], ack: 'Say again, command not understood.', error: 'parse' };
  }
  return { directives: parsed.directives, ack: String(parsed.ack ?? 'Copy that.') };
}

// ---- verification: Decision 2 via the real Decisions API ----
// Typed yes/no, choice and rubric scores over shared input, zero text tokens.

export async function decisions({ input, questions }) {
  const res = await fetch(`${BASE}/decisions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': getKey() },
    body: JSON.stringify({ model: 'gemini-decision-2', input, questions }),
  });
  if (!res.ok) {
    const txt = await res.text();
    const err = new Error(`decisions HTTP ${res.status}: ${txt.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return await res.json();
}

// Verify a contested detection: is this heat signature a living human?
export async function verifyDetection({ imageBase64 }) {
  const input = [
    { type: 'text', text: 'Thermal camera frame from a rescue robot inside a collapsed building. Living humans have a concentrated vertical hot core; pipes, panels and residual fire do not.' },
    { type: 'image', data: imageBase64, mime_type: 'image/png' },
  ];
  const questions = {
    is_living_human: {
      type: 'noul',
      instructions: 'Does this thermal frame show a living human survivor?',
    },
  };
  const out = await decisions({ input, questions });
  const a = out.answers?.is_living_human ?? {};
  return { pYes: a.noul ?? 0, confidence: a.confidence ?? 0 };
}

// Rubric scoring for the after-action report.
export async function scoreMission({ summary }) {
  const questions = {
    tactical_quality: {
      type: 'score',
      instructions: 'Rate the commander tactical performance in this simulated rescue mission: prioritization, adaptation to aftershocks, efficiency of robot allocation.',
      criteria: ['poor', 'weak', 'adequate', 'strong', 'excellent'],
    },
  };
  const out = await decisions({ input: summary, questions });
  const a = out.answers?.tactical_quality ?? {};
  return { score: a.score ?? null, probabilities: a.probabilities ?? null, confidence: a.confidence ?? 0 };
}


// ---- perception classifier: Decision 2 judges a zoomed heat-blob crop ----
// The blob crop is produced by classical detection on camera pixels. The
// model only answers what the heat source is, never where it is.

export async function classifyBlob({ imageBase64 }) {
  const input = [
    { type: 'text', text: 'Zoomed thermal camera frame from a search-and-rescue robot, centered on one heat source inside a collapsed building. Living humans appear as a concentrated vertical torso-shaped mass with a hot core. Pipes are thin horizontal streaks, electrical panels are weak diffuse squares, machinery and residual fire are diffuse or geometric. Answer only whether the central heat source is a living human.' },
    { type: 'image', data: imageBase64, mime_type: 'image/png' },
  ];
  const questions = {
    is_living_human: {
      type: 'noul',
      instructions: 'Is the central heat source in this thermal closeup a living human survivor?',
    },
  };
  const out = await decisions({ input, questions });
  const a = out.answers?.is_living_human ?? {};
  return { pYes: a.noul ?? 0, confidence: a.confidence ?? 0 };
}

// ---- transcription: gemini-transcribe-1 for push-to-talk commands ----

export async function transcribe({ audioBase64, mimeType }) {
  const mime = (mimeType || 'audio/webm').split(';')[0];
  const data = await post('gemini-transcribe-1', {
    contents: [{ parts: [
      { inline_data: { mime_type: mime, data: audioBase64 } },
      { text: 'Transcribe this short voice command for a robot rescue team. Return only the exact words spoken, in English if the speaker used English. No commentary.' },
    ]}],
    generationConfig: { temperature: 0 },
  });
  return { text: textOf(data).trim() };
}

// ---- after-action narrative ----

export async function report({ metrics, events }) {
  const prompt = `You are the after-action review officer of a search-and-rescue robot training exercise.
Write a concise, honest after-action report (max 180 words) of this simulated mission.
Metrics: ${JSON.stringify(metrics)}
Key events: ${JSON.stringify(events.slice(-30))}
Cover: victims extracted vs lost, detection performance including false alarms, notable tactical moments, one concrete improvement. Speak like a professional training debrief, not marketing. End with a one-line letter grade (A-F) for the commander's performance.`;
  const data = await post('gemini-helium', {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.4, thinkingConfig: { thinkingLevel: 'medium' } },
  });
  return { report: textOf(data) };
}
