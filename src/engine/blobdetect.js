// Classical thermal blob detection on rendered pixels. No ground truth:
// this reads the same pixels the vision model sees and proposes candidate
// hot spots for classification. Connected components over a heat threshold.

// frame: { width, height, data (RGBA Uint8Array) }
// returns blobs: [{ px, py, mass, size, nx, ny }] where nx/ny are normalized 0-1
export function detectBlobs(frame, opts = {}) {
  const { width: W, height: H, data } = frame;
  const hotThresh = opts.hotThresh ?? 95;
  const minSize = opts.minSize ?? 5;
  const maxBlobs = opts.maxBlobs ?? 8;

  const hot = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) {
    const r = data[i * 4], g = data[i * 4 + 1], b = data[i * 4 + 2];
    // heat signature: strong red dominance over green/blue
    if (r > hotThresh && r > g * 1.9 && r > b * 3.2) hot[i] = 1;
  }

  const seen = new Uint8Array(W * H);
  const blobs = [];
  for (let start = 0; start < W * H; start++) {
    if (!hot[start] || seen[start]) continue;
    // BFS flood fill
    const stack = [start];
    seen[start] = 1;
    let count = 0, sx = 0, sy = 0, mass = 0;
    while (stack.length) {
      const i = stack.pop();
      const x = i % W, y = Math.floor(i / W);
      count++;
      sx += x; sy += y;
      mass += data[i * 4];
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx2 = x + dx, ny2 = y + dy;
        if (nx2 < 0 || ny2 < 0 || nx2 >= W || ny2 >= H) continue;
        const ni = ny2 * W + nx2;
        if (hot[ni] && !seen[ni]) { seen[ni] = 1; stack.push(ni); }
      }
    }
    if (count >= minSize) {
      blobs.push({
        px: sx / count, py: sy / count,
        mass: mass / count, size: count,
        nx: (sx / count) / W, ny: (sy / count) / H,
      });
    }
  }
  blobs.sort((a, b) => b.mass * b.size - a.mass * a.size);
  return blobs.slice(0, maxBlobs);
}

// Convert pixel position to world cell coords for a viewport centered on
// cell (cx, cy) with radius r and cellPx pixels per cell.
export function blobToCell(blob, cx, cy, radius, cellPx) {
  const x0 = cx - radius, y0 = cy - radius;
  return {
    x: x0 + blob.px / cellPx,
    y: y0 + blob.py / cellPx,
  };
}
