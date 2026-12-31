// A* pathfinding with binary heap priority queue. Passability via callback.

export function astar(grid, w, h, sx, sy, tx, ty, passable) {
  if (sx === tx && sy === ty) return [{ x: sx, y: sy }];
  const key = (x, y) => y * w + x;
  const came = new Map();
  const gScore = new Map();
  const pos = new Map();
  const hCost = (x, y) => Math.abs(x - tx) + Math.abs(y - ty);

  // binary heap of [f, k]
  const heap = [];
  const push = (f, k) => {
    heap.push([f, k]);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };

  const sk = key(sx, sy);
  gScore.set(sk, 0);
  pos.set(sk, { x: sx, y: sy });
  push(hCost(sx, sy), sk);
  const inOpen = new Set([sk]);
  let expansions = 0;
  const maxExpansions = w * h * 2;

  while (heap.length > 0 && expansions++ < maxExpansions) {
    const [, bestK] = pop();
    if (!inOpen.has(bestK)) continue;
    inOpen.delete(bestK);
    const cur = pos.get(bestK);
    if (cur.x === tx && cur.y === ty) {
      const path = [cur];
      let k = bestK;
      while (came.has(k)) {
        k = came.get(k);
        path.unshift(pos.get(k));
      }
      return path;
    }
    const cg = gScore.get(bestK);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cur.x + dx, ny = cur.y + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      if (!passable(nx, ny)) continue;
      const nk = key(nx, ny);
      const ng = cg + 1;
      if (ng < (gScore.get(nk) ?? Infinity)) {
        gScore.set(nk, ng);
        came.set(nk, bestK);
        pos.set(nk, { x: nx, y: ny });
        push(ng + hCost(nx, ny), nk);
        inOpen.add(nk);
      }
    }
  }
  return null;
}

// Bresenham line-of-sight over the grid.
export function lineOfSight(x0, y0, x1, y1, blocked) {
  let dx = Math.abs(x1 - x0), dy = Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
  let err = dx - dy, x = x0, y = y0;
  while (!(x === x1 && y === y1)) {
    if (!(x === x0 && y === y0) && blocked(x, y)) return false;
    const e2 = 2 * err;
    if (e2 > -dy) { err -= dy; x += sx; }
    if (e2 < dx) { err += dx; y += sy; }
  }
  return true;
}
