import { verifyDetection } from '../serverlib/gemini.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'method' }); return; }
  try {
    const out = await verifyDetection(req.body ?? {});
    res.status(200).json(out);
  } catch (e) {
    res.status(e.status ?? 500).json({ error: String(e.message ?? e).slice(0, 200) });
  }
}
