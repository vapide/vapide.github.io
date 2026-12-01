// Position generation and validation. No DOM: used by the Web Worker,
// the offline corpus builder (tools/build-corpus.mjs) and the tests.
//
// Method: random legal games from the starting position, biased toward
// captures, checks and promotions so material comes off and positions get
// sharp. At each ply we look for positions where the side to move has a
// checkmate available. Every candidate is then re-checked independently by
// playing *every* legal move and asking chess.js whether it is mate.
// Because candidates come from legal play, they are reachable positions.

import { Chess, validateFen } from '../../vendor/chess.js';
import { Rng } from '../garden/rng.js';

export const VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const now = () => (globalThis.performance ? performance.now() : Date.now());

export function material(chess) {
  const m = { w: 0, b: 0 };
  for (const row of chess.board()) for (const sq of row) if (sq) m[sq.color] += VALUES[sq.type];
  return m;
}

export const uci = (m) => m.from + m.to + (m.promotion ?? '');

// All legal moves that deliver mate, found by brute force.
export function findMates(chess) {
  const mates = [];
  for (const m of chess.moves({ verbose: true })) {
    chess.move({ from: m.from, to: m.to, promotion: m.promotion });
    if (chess.isCheckmate()) mates.push(m);
    chess.undo();
  }
  return mates;
}

function kingSquare(chess, color) {
  const b = chess.board();
  for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
    const s = b[r][f];
    if (s && s.type === 'k' && s.color === color) return s.square;
  }
  return null;
}

const FILES = 'abcdefgh';
function neighbours(sq) {
  const f = FILES.indexOf(sq[0]), r = Number(sq[1]);
  const out = [];
  for (let df = -1; df <= 1; df++) for (let dr = -1; dr <= 1; dr++) {
    if (!df && !dr) continue;
    const nf = f + df, nr = r + dr;
    if (nf >= 0 && nf < 8 && nr >= 1 && nr <= 8) out.push(FILES[nf] + nr);
  }
  return out;
}

// What kind of mate is this? (used for the "odd mates" mode)
export function mateFeatures(chess, m) {
  const stm = chess.turn();
  const opp = stm === 'w' ? 'b' : 'w';
  const f = [];
  if (m.promotion && m.promotion !== 'q') f.push('underpromotion');
  if (m.flags.includes('e')) f.push('en-passant');
  if (m.flags.includes('k') || m.flags.includes('q')) f.push('castling');
  if (m.piece === 'k') f.push('king-move');
  if (m.piece === 'p' && !m.promotion && !m.flags.includes('e')) f.push('pawn');
  chess.move({ from: m.from, to: m.to, promotion: m.promotion });
  const ks = kingSquare(chess, opp);
  const checkers = chess.attackers(ks, stm).length;
  if (checkers >= 2) f.push('double-check');
  if (m.piece === 'n' && checkers === 1) {
    const smothered = neighbours(ks).every((s) => { const p = chess.get(s); return p && p.color === opp; });
    if (smothered) f.push('smothered');
  }
  chess.undo();
  const mat = material(chess);
  if (mat[stm] - mat[opp] <= -5) f.push('down-material');
  return f;
}

export const CATEGORY_LABELS = {
  'underpromotion': 'Mate with an underpromotion',
  'en-passant': 'Mate by en passant',
  'castling': 'Mate by castling',
  'king-move': 'Mate by moving the king',
  'double-check': 'Mate by double check',
  'smothered': 'Smothered mate',
  'down-material': 'Mate while down a rook or more',
  'pawn': 'Mate with a pawn',
};

// Score a candidate: higher is a better puzzle.
export function assess(fen) {
  const chess = new Chess(fen);
  const mates = findMates(chess);
  if (!mates.length) return null;
  const stm = chess.turn();
  const opp = stm === 'w' ? 'b' : 'w';
  const mat = material(chess);
  const diff = mat[stm] - mat[opp];
  const moves = chess.moves({ verbose: true });
  const checks = moves.filter((m) => /[+#]$/.test(m.san)).length;
  const m0 = mates[0];
  let score = 0;
  if (mates.length === 1) score += 4; else if (mates.length === 2) score += 1; else score -= 6;
  if (!m0.captured) score += 2;
  if ('nbp'.includes(m0.piece)) score += 1.5; else if (m0.piece === 'r') score += 0.5;
  if (diff <= 0) score += 2;
  if (diff <= -4) score += 1;
  if (diff >= 8) score -= 3;
  if (moves.length >= 20) score += 1;
  if (checks >= 3) score += 1;
  if (chess.inCheck()) score -= 1;
  if (mat.w + mat.b < 8) score -= 1;
  return {
    fen,
    mates: mates.map(uci),
    san: mates.map((m) => m.san),
    unique: mates.length === 1,
    features: [...new Set(mates.flatMap((m) => mateFeatures(chess, m)))],
    score: Math.round(score * 10) / 10,
    diff, legal: moves.length,
  };
}

function pickMove(rng, moves) {
  // bias toward forcing and material-changing moves, but never play mate
  // (we want the game to continue so the other side can stumble into one)
  let total = 0;
  const w = moves.map((m) => {
    if (m.san.endsWith('#')) return 0;
    let x = 1;
    if (m.captured) x += 1.5 + VALUES[m.captured] * 0.6;
    if (m.san.endsWith('+')) x += 1.5;
    if (m.promotion) x += 3;
    if (m.flags.includes('k') || m.flags.includes('q')) x += 2;
    total += x;
    return x;
  });
  if (total === 0) return null;
  let r = rng.float() * total;
  for (let i = 0; i < moves.length; i++) if ((r -= w[i]) <= 0) return moves[i];
  return moves[moves.length - 1];
}

// One random game; returns FENs where the side to move has a mate.
export function playout(rng, { minPly = 14, maxPly = 110 } = {}) {
  const chess = new Chess();
  const limit = rng.int(minPly + 8, maxPly);
  const found = [];
  for (let ply = 0; ply < limit; ply++) {
    const moves = chess.moves({ verbose: true });
    if (!moves.length) break;
    if (ply >= minPly && moves.some((m) => m.san.endsWith('#'))) found.push(chess.fen());
    const m = pickMove(rng, moves);
    if (!m) break;
    chess.move({ from: m.from, to: m.to, promotion: m.promotion });
    if (chess.isDraw()) break;
  }
  return found;
}

// Search for a puzzle within a time budget.
//   mode 'mate1': best-scoring mate in one (unique mate preferred)
//   mode 'feature': a mate with the given feature (e.g. 'smothered')
function search({ seed, budgetMs = 1200, mode = 'mate1', feature = null, goodEnough = 8 } = {}) {
  const rng = new Rng(seed >>> 0);
  const t0 = now();
  let best = null, games = 0, candidates = 0, done = false;
  // one random game per step
  const step = () => {
    if (done || now() - t0 >= budgetMs) { done = true; return false; }
    games++;
    for (const fen of playout(rng)) {
      candidates++;
      const a = assess(fen);
      if (!a || a.mates.length > 2) continue;
      if (mode === 'feature') {
        if (!a.features.includes(feature)) continue;
        // feature hunting: any mate count, prefer unique
        if (!best || a.score > best.score) best = a;
        if (a.unique) break;
      } else {
        if (!best || a.score > best.score) best = a;
      }
      if (now() - t0 >= budgetMs) break;
    }
    if (best && (mode === 'feature' ? best.unique : best.score >= goodEnough)) done = true;
    return !done;
  };
  const result = () => ({ puzzle: best && validatePuzzle(best).ok ? best : null, games, candidates, ms: Math.round(now() - t0) });
  return { step, result };
}

export function generate(opts) {
  const s = search(opts);
  while (s.step());
  return s.result();
}

// Same search, but gives the browser a turn between games (used when no
// Web Worker is available).
export async function generateAsync(opts) {
  const s = search(opts);
  while (s.step()) await new Promise((r) => setTimeout(r, 0));
  return s.result();
}

// ------------------------------------------------------------ validation

// Independent checks; never trust the generator's own bookkeeping.
export function validatePuzzle(p) {
  const errors = [];
  const v = validateFen(p.fen);
  if (!v.ok) return { ok: false, errors: ['invalid FEN: ' + v.error] };
  let chess;
  try { chess = new Chess(p.fen); } catch (e) { return { ok: false, errors: ['chess.js rejected FEN: ' + e.message] }; }
  const stm = chess.turn(), opp = stm === 'w' ? 'b' : 'w';
  const board = chess.board();
  const kings = { w: [], b: [] };
  let whitePawns = 0, blackPawns = 0;
  for (const row of board) for (const s of row) {
    if (!s) continue;
    if (s.type === 'k') kings[s.color].push(s.square);
    if (s.type === 'p') {
      if (s.square[1] === '1' || s.square[1] === '8') errors.push('pawn on back rank ' + s.square);
      if (s.color === 'w') whitePawns++; else blackPawns++;
    }
  }
  if (kings.w.length !== 1 || kings.b.length !== 1) errors.push('need exactly one king per side');
  else {
    const [a, b] = [kings.w[0], kings.b[0]];
    if (Math.abs(a.charCodeAt(0) - b.charCodeAt(0)) <= 1 && Math.abs(a[1] - b[1]) <= 1) errors.push('kings adjacent');
    if (chess.attackers(kings[opp][0], stm).length) errors.push('side not to move is in check');
  }
  if (whitePawns > 8 || blackPawns > 8) errors.push('too many pawns');
  const [, , castling, ep] = p.fen.split(' ');
  const at = (sq, t, c) => { const x = chess.get(sq); return x && x.type === t && x.color === c; };
  if (castling.includes('K') && !(at('e1', 'k', 'w') && at('h1', 'r', 'w'))) errors.push('castling K inconsistent');
  if (castling.includes('Q') && !(at('e1', 'k', 'w') && at('a1', 'r', 'w'))) errors.push('castling Q inconsistent');
  if (castling.includes('k') && !(at('e8', 'k', 'b') && at('h8', 'r', 'b'))) errors.push('castling k inconsistent');
  if (castling.includes('q') && !(at('e8', 'k', 'b') && at('a8', 'r', 'b'))) errors.push('castling q inconsistent');
  if (ep !== '-') {
    const rank = stm === 'w' ? '6' : '3';
    const pawnSq = ep[0] + (stm === 'w' ? '5' : '4');
    if (ep[1] !== rank || !at(pawnSq, 'p', opp) || chess.get(ep)) errors.push('en passant square inconsistent');
  }
  const mates = findMates(chess).map(uci).sort();
  const claimed = [...p.mates].sort();
  if (!mates.length) errors.push('no mate in one');
  if (mates.join() !== claimed.join()) errors.push(`mate list mismatch: found ${mates} claimed ${claimed}`);
  // play each claimed mate for real
  for (const u of claimed) {
    const c2 = new Chess(p.fen);
    try {
      c2.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
      if (!c2.isCheckmate()) errors.push('claimed mate is not mate: ' + u);
    } catch { errors.push('claimed mate is illegal: ' + u); }
  }
  return { ok: errors.length === 0, errors };
}
