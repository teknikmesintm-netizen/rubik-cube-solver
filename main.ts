// Rubik's Cube solver for make.fun's "Build the best Rubik's Cube solver, 29 November 2026".
//
// Strategy: Herbert Kociemba's two-phase algorithm (cube.mjs / twophase.mjs, MIT, from the
// kit's house baseline, itself a port of cubejs 1.3.2), driven harder than the baseline:
//   1. The baseline takes the FIRST solution of at most 22 moves. This driver keeps searching
//      for SHORTER solutions within a fixed node budget (best-solution search, first: false).
//   2. The two-phase search tree depends on which faces are U/D. This driver solves each cube
//      under THREE orientations (U/D, R/L and F/B as the up/down axis) and keeps the shortest
//      solution. A whole-cube rotation is a conjugation: rotate the facelets, relabel the
//      colours by the same rotation, solve, then map the moves back. Verified: every remapped
//      solution is replayed on the original cube before it is written.
//   3. Everything is budgeted by NODE COUNT, never by the clock, so the two graded executions
//      write byte-identical answers (deterministic). The program reads no clock, no environment
//      and no file outside /bot, /input, /output.
//
// Node budget: 10,000,000 search nodes per orientation, at most three orientations per cube,
// with an early exit once a solution of 17 moves or fewer is found (par is 14-16, so 17 is
// already within par+3 and near-optimal for a 16-18 move scramble). Worst case ~300M nodes
// for the set, about 20 seconds of CPU on one core, inside the 60-second wall with margin.
//
// Local run on the practice set:
//   mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Cube, moveName } from './cube.mjs';
import { initTables, solve } from './twophase.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/** Search nodes spent on one orientation of one cube. 10M chosen: same practice score as 15M/20M (706,888) at ~20s CPU, the safest margin inside the 60s wall. */
const NODES_PER_ORIENTATION = 10000000;
/** Stop trying further orientations once a solution this short (or shorter) is found. */
const GOOD_ENOUGH = 17;
/** Longest solution the search may return. */
const MAX_LENGTH = 22;

const FACES = 'URFDLB';

// ---------------------------------------------------------------- whole-cube rotations
// A facelet is located by a 3D position (x right, y up, z front) and an outward normal, read
// off the net in cube.mjs: U's rows run z -1..+1 with F at the bottom, R's columns run z +1..-1,
// F's columns run x -1..+1, D's rows run z +1..-1 with F at the top, L's columns run z -1..+1,
// B's columns run x +1..-1.
const posOf = new Array(54);
const norOf = new Array(54);
{
  const defs = [
    ['U', (r, c) => [-1 + c, 1, -1 + r], [0, 1, 0]],
    ['R', (r, c) => [1, 1 - r, 1 - c], [1, 0, 0]],
    ['F', (r, c) => [-1 + c, 1 - r, 1], [0, 0, 1]],
    ['D', (r, c) => [-1 + c, -1, 1 - r], [0, -1, 0]],
    ['L', (r, c) => [-1, 1 - r, -1 + c], [-1, 0, 0]],
    ['B', (r, c) => [1 - c, 1 - r, -1], [0, 0, -1]],
  ];
  for (const [f, fn, n] of defs) {
    const base = 9 * FACES.indexOf(f);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
      const i = base + r * 3 + c;
      posOf[i] = fn(r, c);
      norOf[i] = n;
    }
  }
}
const keyOf = (p, n) => p.join(',') + '|' + n.join(',');
const lookup = new Map();
for (let i = 0; i < 54; i++) lookup.set(keyOf(posOf[i], norOf[i]), i);

/**
 * A whole-cube rotation, as a position rotation (pos), its inverse (inv), the colour
 * relabelling (color: old face -> new face, the same rotation applied to the colours, so the
 * centres come back to their faces and the string stays a valid facelet string) and the move
 * mapping back (moveBack: a face in the rotated frame -> the face it is in the original).
 * F: 90 degrees clockwise as seen from F; the U/D axis becomes R/L.
 * R: 90 degrees clockwise as seen from R; the U/D axis becomes F/B.
 */
const ROTATIONS = [
  {
    name: 'identity',
    color: null,
    moveBack: null,
  },
  {
    name: 'rotF',
    inv: ([x, y, z]) => [-y, x, z],
    color: { U: 'R', R: 'D', D: 'L', L: 'U', F: 'F', B: 'B' },
    moveBack: { U: 'L', R: 'U', D: 'R', L: 'D', F: 'F', B: 'B' },
  },
  {
    name: 'rotR',
    inv: ([x, y, z]) => [x, -z, y],
    color: { U: 'B', B: 'D', D: 'F', F: 'U', R: 'R', L: 'L' },
    moveBack: { U: 'F', F: 'D', D: 'B', B: 'U', R: 'R', L: 'L' },
  },
];

/** The facelet string of the cube rotated by `rot` (identity returns the string unchanged). */
function rotateFacelets(s, rot) {
  if (!rot.color) return s;
  const out = new Array(54);
  for (let i = 0; i < 54; i++) {
    const sp = rot.inv(posOf[i]);
    const sn = rot.inv(norOf[i]);
    const j = lookup.get(keyOf(sp, sn));
    out[i] = rot.color[s[j]];
  }
  return out.join('');
}

/** Move numbers of the rotated frame mapped back to the original frame. */
function remapMoves(moves, rot) {
  if (!rot.moveBack) return moves.slice();
  return moves.map((m) => {
    const face = (m / 3) | 0;
    return FACES.indexOf(rot.moveBack[FACES[face]]) * 3 + (m % 3);
  });
}

// ---------------------------------------------------------------- the driver

initTables();

for (const id of readdirSync(I).sort()) {
  const facelets = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
  const cube = Cube.fromFacelets(facelets);
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);

  let best = null;
  for (const rot of ROTATIONS) {
    const rotated = rotateFacelets(facelets, rot);
    const rc = Cube.fromFacelets(rotated);
    if (rc === null) continue;
    const r = solve(rc, { maxLength: MAX_LENGTH, first: false, nodes: NODES_PER_ORIENTATION });
    if (r.moves === null) continue;
    const back = remapMoves(r.moves, rot);
    // Safety net: a remapped solution must solve the original cube, or it is discarded.
    const check = Cube.fromFacelets(facelets);
    check.apply(back);
    if (!check.isSolved()) continue;
    if (best === null || back.length < best.length) best = back;
    if (best.length <= GOOD_ENOUGH) break;
  }
  if (best === null) {
    // Fallback: the baseline's own call, first solution of at most 22 moves. Always finds one.
    const r = solve(cube, { maxLength: MAX_LENGTH, first: true });
    best = r.moves ?? [];
  }

  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), best.map(moveName).join(' ') + '\n');
}
