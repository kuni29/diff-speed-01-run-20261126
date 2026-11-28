// diff-speed: a faster drop-in for makefun-diff 1.0.0 (MIT).
//
// run(input) returns exactly makefun-diff 1.0.0's patch of input { old, new } as one string.
// The algorithm is the reference's own rule, re-implemented for speed:
//
//   - Lines: a text is cut after every "\n" (\r is part of its line); a last line with no
//     "\n" is a line too. Two lines are equal only as the same code units, "\n" included.
//   - Common prefix of lines is kept, then the common suffix of what is left.
//   - Between them, Myers's greedy search: on each diagonal the path furthest into the old
//     text wins, a deletion wins over an insertion on a tie (the opposite of jsdiff), no
//     move past either text's end, no edge-diagonal pruning, every run of equal lines
//     followed to its end. The first path to reach both ends is the script.
//   - Patch: "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I", hunks
//     "@ os ol ns nl", "=" / "-" / "+" lines, deletions before insertions in each run,
//     up to 3 kept lines of context, runs at most 6 kept lines apart share a hunk, a line
//     with no trailing newline is written with one and followed by a "%" line.
//     Identical texts are the header line alone.
//
// Speed: lines are interned to integer ids once (so every comparison in the search is an
// int compare), and the search stores, for every depth d, the furthest old position reached
// on each diagonal in one flat Int32Array (value = oldPos + 1, -1 = no path). The winning
// path is then rebuilt by walking those snapshots backwards, re-deriving each step's
// deletion/insertion choice with the reference's own rule, which reproduces the reference's
// edit script exactly. Nothing is cached between cases: each run() call interns afresh.
//
// For an edit distance above MAX_FAST_D (far above anything the case generator can draw)
// the snapshot table would grow past its cap, so the search falls back to a direct,
// same-rule re-implementation of the reference's linked-list search (editRunsSlow below),
// which is correct for any input and only ever runs on inputs the fast path declines.

/** Kept / deleted / inserted line, as the patch writes them. */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** Above this edit distance the snapshot table is declined and the slow search runs. */
const MAX_FAST_D = 11000;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function splitLines(text) {
  const lines = [];
  let start = 0;
  for (;;) {
    const idx = text.indexOf('\n', start);
    if (idx === -1) {
      if (start < text.length) lines.push(text.slice(start));
      return lines;
    }
    lines.push(text.slice(start, idx + 1));
    start = idx + 1;
  }
}

/**
 * Both texts' lines interned to integer ids through one shared map, so a line shared by
 * the two texts (or repeated inside one) gets one id and every later comparison is `===`
 * on ints. Returns [aIds, bIds] as Int32Arrays in the texts' line order.
 */
function internLines(aLines, bLines) {
  const ids = new Map();
  const aIds = new Int32Array(aLines.length);
  const bIds = new Int32Array(bLines.length);
  for (let i = 0; i < aLines.length; i++) {
    const s = aLines[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = ids.size;
      ids.set(s, id);
    }
    aIds[i] = id;
  }
  for (let i = 0; i < bLines.length; i++) {
    const s = bLines[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = ids.size;
      ids.set(s, id);
    }
    bIds[i] = id;
  }
  return [aIds, bIds];
}

// --------------------------------------------------------------- the slow search
// A direct re-implementation of the reference's editRuns (its addToPath / extractCommon /
// bestPath loop), on integer line ids. Only used when the fast search declines (edit
// distance above MAX_FAST_D); it returns the same runs for any input.

function addToPathSlow(path, kind, oldPosInc) {
  const last = path.lastComponent;
  if (last !== undefined && last.kind === kind) {
    return { oldPos: path.oldPos + oldPosInc, lastComponent: { count: last.count + 1, kind, previousComponent: last.previousComponent } };
  }
  return { oldPos: path.oldPos + oldPosInc, lastComponent: { count: 1, kind, previousComponent: last } };
}

function extractCommonSlow(path, newTokens, oldTokens, diagonal) {
  const newLen = newTokens.length;
  const oldLen = oldTokens.length;
  let oldPos = path.oldPos;
  let newPos = oldPos - diagonal;
  let common = 0;
  while (newPos + 1 < newLen && oldPos + 1 < oldLen && oldTokens[oldPos + 1] === newTokens[newPos + 1]) {
    newPos++;
    oldPos++;
    common++;
  }
  if (common > 0) path.lastComponent = { count: common, kind: KEEP, previousComponent: path.lastComponent };
  path.oldPos = oldPos;
  return newPos;
}

function editRunsSlow(oldTokens, newTokens) {
  const oldLen = oldTokens.length;
  const newLen = newTokens.length;
  const runsOf = (lastComponent) => {
    const runs = [];
    for (let c = lastComponent; c !== undefined; c = c.previousComponent) runs.push({ kind: c.kind, count: c.count });
    return runs.reverse();
  };
  const maxEdit = oldLen + newLen;
  const offset = maxEdit + 1;
  const bestPath = new Array(2 * maxEdit + 3);
  bestPath[offset] = { oldPos: -1, lastComponent: undefined };
  let newPos = extractCommonSlow(bestPath[offset], newTokens, oldTokens, 0);
  if (bestPath[offset].oldPos + 1 >= oldLen && newPos + 1 >= newLen) return runsOf(bestPath[offset].lastComponent);
  for (let d = 1; d <= maxEdit; d++) {
    for (let k = -d; k <= d; k += 2) {
      const removePath = bestPath[offset + k - 1];
      const addPath = bestPath[offset + k + 1];
      if (removePath !== undefined) bestPath[offset + k - 1] = undefined;
      const canRemove = removePath !== undefined && removePath.oldPos + 1 < oldLen;
      const canAdd = addPath !== undefined && addPath.oldPos - k < newLen;
      if (!canRemove && !canAdd) {
        bestPath[offset + k] = undefined;
        continue;
      }
      const byDeletion = canRemove ? removePath.oldPos + 1 : -2;
      const byInsertion = canAdd ? addPath.oldPos : -2;
      const path = byDeletion >= byInsertion ? addToPathSlow(removePath, DELETE, 1) : addToPathSlow(addPath, INSERT, 0);
      newPos = extractCommonSlow(path, newTokens, oldTokens, k);
      if (path.oldPos + 1 >= oldLen && newPos + 1 >= newLen) return runsOf(path.lastComponent);
      bestPath[offset + k] = path;
    }
  }
  throw new Error('diff-speed: the search ended without reaching both ends');
}

// --------------------------------------------------------------- the fast search
// Snapshots: one flat Int32Array holding, for every depth d, the furthest old position
// reached on each diagonal k = -d, -d+2, ..., d (index j = (k + d) / 2 within the depth's
// slice). A stored value is oldPos + 1 (so 0 means no old line consumed yet) and -1 means
// no path reaches that diagonal at that depth. offs[d] is where depth d's slice starts.

function editRunsFast(a, b) {
  const aLen = a.length;
  const bLen = b.length;
  // The search reads one past each end, so both arrays carry a sentinel id no line has:
  // the snake then stops on its own and needs no bounds checks. (Line ids are >= 0.)
  const ax = new Int32Array(aLen + 1);
  ax.set(a);
  ax[aLen] = -1;
  const bx = new Int32Array(bLen + 1);
  bx.set(b);
  bx[bLen] = -2;
  let cap = 1 << 20;
  let snap = new Int32Array(cap);
  const offs = new Int32Array(MAX_FAST_D + 2);
  offs[0] = 0;

  // Depth 0: the snake from (0, 0) on diagonal 0, x and y both consumed counts.
  let x = 0;
  let y = 0;
  while (ax[x] === bx[y]) {
    x++;
    y++;
  }
  snap[0] = x;
  if (x >= aLen && y >= bLen) return [];

  for (let d = 1; d <= MAX_FAST_D; d++) {
    const prevOff = offs[d - 1];
    const curOff = prevOff + d;
    offs[d] = curOff;
    if (curOff + d + 1 > cap) {
      if (curOff + d + 1 > 1 << 26) return editRunsSlow(a, b);
      const grown = new Int32Array(cap * 2);
      grown.set(snap);
      snap = grown;
      cap *= 2;
    }
    // A stored value is the old lines consumed (0..aLen) or -1 for no path. A deletion is
    // possible exactly when the deletion parent consumed fewer than aLen old lines, and
    // an insertion exactly when the insertion parent consumed fewer than bLen new lines
    // (its new count after the insertion is sIns - k); both tests are one unsigned
    // compare, since -1 reads as a huge unsigned value. A deletion wins when its new
    // old count (sDel + 1) reaches at least the insertion's (sIns); starting from s = -1
    // and taking the insertion first, then the deletion when it reaches at least as far,
    // is that rule with one fewer branch. The snapshots are read through subarray views
    // so the JIT can drop the bounds checks (j < d is the view's length).
    const prev = snap.subarray(prevOff, prevOff + d);
    const cur = snap.subarray(curOff, curOff + d + 1);
    // j = 0 (k = -d): insertion only.
    {
      const k = -d;
      const sIns = prev[0];
      let s = -1;
      if (((sIns - k - 1) >>> 0) < bLen) {
        s = sIns;
        x = s;
        y = s - k;
        while (ax[x] === bx[y]) {
          x++;
          y++;
        }
        s = x;
        if (s >= aLen && s - k >= bLen) return backtrack(aLen, bLen, d, k, snap, offs);
      }
      cur[0] = s;
    }
    // Interior j = 1..d-1: both candidates, one fresh load per diagonal (prev[j] is this
    // step's insertion candidate and the next step's deletion candidate), unrolled by 2.
    let prevVal = prev[0];
    let j = 1;
    let k = 2 - d;
    for (; j + 1 < d; j += 2, k += 4) {
      {
        const sIns = prev[j];
        const sDel = prevVal;
        prevVal = sIns;
        let s = -1;
        if (((sIns - k - 1) >>> 0) < bLen) s = sIns;
        if ((sDel >>> 0) < aLen && sDel + 1 >= s) s = sDel + 1;
        if (s < 0) {
          cur[j] = -1;
        } else {
          x = s;
          y = s - k;
          while (ax[x] === bx[y]) {
            x++;
            y++;
          }
          s = x;
          cur[j] = s;
          if (s >= aLen && s - k >= bLen) return backtrack(aLen, bLen, d, k, snap, offs);
        }
      }
      {
        const k2 = k + 2;
        const sIns = prev[j + 1];
        const sDel = prevVal;
        prevVal = sIns;
        let s = -1;
        if (((sIns - k2 - 1) >>> 0) < bLen) s = sIns;
        if ((sDel >>> 0) < aLen && sDel + 1 >= s) s = sDel + 1;
        if (s < 0) {
          cur[j + 1] = -1;
        } else {
          x = s;
          y = s - k2;
          while (ax[x] === bx[y]) {
            x++;
            y++;
          }
          s = x;
          cur[j + 1] = s;
          if (s >= aLen && s - k2 >= bLen) return backtrack(aLen, bLen, d, k2, snap, offs);
        }
      }
    }
    for (; j < d; j++, k += 2) {
      const sIns = prev[j];
      const sDel = prevVal;
      prevVal = sIns;
      let s = -1;
      if (((sIns - k - 1) >>> 0) < bLen) s = sIns;
      if ((sDel >>> 0) < aLen && sDel + 1 >= s) s = sDel + 1;
      if (s < 0) {
        cur[j] = -1;
        continue;
      }
      x = s;
      y = s - k;
      while (ax[x] === bx[y]) {
        x++;
        y++;
      }
      s = x;
      cur[j] = s;
      if (s >= aLen && s - k >= bLen) return backtrack(aLen, bLen, d, k, snap, offs);
    }
    // j = d (k = d): deletion only.
    {
      const k = d;
      const sDel = prevVal;
      let s = -1;
      if ((sDel >>> 0) < aLen) {
        s = sDel + 1;
        x = s;
        y = s - k;
        while (ax[x] === bx[y]) {
          x++;
          y++;
        }
        s = x;
        if (s >= aLen && s - k >= bLen) return backtrack(aLen, bLen, d, k, snap, offs);
      }
      cur[d] = s;
    }
  }
  return editRunsSlow(a, b);
}

/**
 * Rebuild the edit script from the snapshots: walk the winning path backwards from
 * (D, K), re-deriving each step's deletion/insertion choice with the forward rule, then
 * emit the runs forwards (initial snake, then one edit and its snake per depth), merging
 * runs of one kind that touch.
 */
function backtrack(aLen, bLen, D, K, snap, offs) {
  const ops = new Int8Array(D + 1);
  const snakes = new Int32Array(D + 1);
  let k = K;
  let sCur = snap[offs[D] + ((K + D) >> 1)];
  for (let d = D; d >= 1; d--) {
    const prevOff = offs[d - 1];
    const j = (k + d) >> 1;
    const sDel = j - 1 >= 0 ? snap[prevOff + j - 1] : -1;
    const sIns = j <= d - 1 ? snap[prevOff + j] : -1;
    const canRemove = sDel !== -1 && sDel < aLen;
    const canAdd = sIns !== -1 && sIns - 1 - k < bLen;
    let sAfter;
    let sPrev;
    if (canRemove && (!canAdd || sDel >= sIns - 1)) {
      ops[d] = DELETE;
      sAfter = sDel + 1;
      sPrev = sDel;
      k = k - 1;
    } else {
      ops[d] = INSERT;
      sAfter = sIns;
      sPrev = sIns;
      k = k + 1;
    }
    snakes[d] = sCur - sAfter;
    sCur = sPrev;
  }
  snakes[0] = sCur;
  const runs = [];
  const push = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  };
  push(KEEP, snakes[0]);
  for (let d = 1; d <= D; d++) {
    push(ops[d], 1);
    push(KEEP, snakes[d]);
  }
  return runs;
}

// ---------------------------------------------------------------- the patch

/** One patch line: op + the line, and "\n%\n" after it when the line had no newline. */
function pushLine(out, op, line, bare) {
  if (bare) out.push(op, line, '\n%\n');
  else out.push(op, line);
}

/** makefun-diff 1.0.0's patch of input.old into input.new. */
export function diffPatch(oldText, newText) {
  const aLines = splitLines(oldText);
  const bLines = splitLines(newText);
  const n = aLines.length;
  const m = bLines.length;
  const oldBare = n > 0 && !oldText.endsWith('\n');
  const newBare = m > 0 && !newText.endsWith('\n');
  const [aIds, bIds] = internLines(aLines, bLines);

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  const mid = editRunsFast(aIds.subarray(prefix, n - suffix), bIds.subarray(prefix, m - suffix));
  for (let i = 0; i < mid.length; i++) runs.push(mid[i]);
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c.o; at++) pushLine(out, '=', aLines[at], oldBare && at === n - 1);
      for (let i = 0; i < c.dels; i++) pushLine(out, '-', aLines[c.o + i], oldBare && c.o + i === n - 1);
      for (let i = 0; i < c.ins; i++) pushLine(out, '+', bLines[c.p + i], newBare && c.p + i === m - 1);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) pushLine(out, '=', aLines[at], oldBare && at === n - 1);
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff-speed: the input is { old, new }, two strings');
  }
  return diffPatch(input.old, input.new);
}
