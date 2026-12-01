// The chess game box: generated mate-in-one puzzles and rarer mates.
import { Chess, validateFen } from '../../vendor/chess.js';
import { Board } from './board.js';
import { findMates, uci, validatePuzzle, generateAsync, CATEGORY_LABELS } from './generator.js';
import { randomSeed } from '../garden/rng.js';

// Features common enough to find live in a couple of seconds; the others
// come from the offline set, and the page says so.
const LIVE_FEATURES = []; // all of these are too rare to find live (see corpus stats)
const ODD_ORDER = ['smothered', 'double-check', 'underpromotion', 'down-material', 'pawn'];
const ASK = {
  'underpromotion': 'Find the mate. It needs an underpromotion.',
  'en-passant': 'Find the mate. It is en passant.',
  'castling': 'Find the mate. It is castling.',
  'king-move': 'Find the mate. The king moves.',
  'double-check': 'Find the double-check mate.',
  'smothered': 'Find the smothered mate.',
  'down-material': 'You are a rook or more down. Mate anyway.',
  'pawn': 'Find the pawn mate.',
};

// The pre-checked puzzle set is a plain script that assigns a global, so it
// also loads when the page is opened straight from disk (file://), where
// fetch() is not allowed.
let corpusPromise = null;
function loadCorpus(url) {
  if (globalThis.__VAPIDE_CORPUS__) return Promise.resolve(globalThis.__VAPIDE_CORPUS__);
  return (corpusPromise ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = url;
    s.onload = () => (globalThis.__VAPIDE_CORPUS__ ? resolve(globalThis.__VAPIDE_CORPUS__) : reject(new Error('corpus empty')));
    s.onerror = () => { corpusPromise = null; reject(new Error('corpus failed to load')); };
    document.head.append(s);
  }));
}

const WORKER_FAILED = Symbol('worker failed');

const TEMPLATE = `
<div class="game-bar">
  <div class="tabs" role="tablist" aria-label="Puzzle type">
    <button type="button" role="tab" data-mode="mate1" aria-selected="true">Mate in one</button>
    <button type="button" role="tab" data-mode="odd" aria-selected="false">Odd mates</button>
  </div>
  <button type="button" class="game-flip" data-a="flip" aria-label="Flip the board">flip</button>
</div>
<div class="game-main">
  <div class="board-wrap"><div class="board-el"></div></div>
  <div class="game-side">
    <p class="game-prompt"><span class="turn" aria-hidden="true"></span><span data-prompt>Setting up…</span></p>
    <label class="odd-pick" hidden>Kind of mate
      <select data-odd>
        <option value="">surprise me</option>
        ${ODD_ORDER.map((f) => `<option value="${f}">${CATEGORY_LABELS[f].replace(/^Mate /, '').replace(/^with /, '').replace(/^by /, '')}</option>`).join('')}
      </select>
    </label>
    <p class="game-feedback" aria-live="polite" data-feedback></p>
    <div class="game-actions">
      <button type="button" data-a="hint">Hint</button>
      <button type="button" data-a="solve">Show the mate</button>
      <button type="button" data-a="reset">Reset</button>
      <button type="button" data-a="next" class="go">New position</button>
    </div>
    <ol class="game-moves" aria-label="Moves played"></ol>
    <p class="game-source" data-source></p>
    <details class="game-setup">
      <summary>Set up your own position</summary>
      <form data-fen-form>
        <label for="fen-input">FEN</label>
        <input id="fen-input" name="fen" spellcheck="false" autocomplete="off" placeholder="8/8/8/8/8/8/8/8 w - - 0 1">
        <button type="submit">Load</button>
      </form>
      <p class="game-error" data-fen-error role="alert"></p>
    </details>
  </div>
</div>`;

export class ChessApp {
  constructor(root, opts = {}) {
    this.root = root;
    this.opts = opts;
    root.innerHTML = TEMPLATE;
    root.classList.add('game');
    this.$ = (s) => root.querySelector(s);
    this.mode = 'mate1';
    this.chess = new Chess();
    this.puzzle = null;
    this.solved = false;
    this.locked = false;
    this.recent = [];
    this.board = new Board(this.$('.board-el'), {
      legal: (sq) => (this.locked ? [] : this.chess.moves({ square: sq, verbose: true })),
      onMove: (m) => this.onMove(m),
      canMove: (c) => !this.locked && c === this.chess.turn(),
    });
    this.bind();
    this.render();
    this.next();
  }

  // ---------------------------------------------------------- generation

  worker() {
    if (!this._worker) {
      this._worker = new Worker(this.opts.workerUrl);
      this._pending = new Map();
      this._worker.onmessage = (e) => { const p = this._pending.get(e.data.id); if (p) { this._pending.delete(e.data.id); p(e.data); } };
      // e.g. a page opened from file://, where browsers refuse to start workers
      this._worker.onerror = (e) => { e.preventDefault?.(); for (const p of this._pending.values()) p(WORKER_FAILED); this._pending.clear(); this._worker?.terminate(); this._worker = null; };
    }
    return this._worker;
  }

  viaWorker(opts) {
    let w;
    try { w = this.worker(); } catch { return Promise.resolve(WORKER_FAILED); }
    const id = Math.random().toString(36).slice(2);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        // generator overran its budget (slow device?) – give up on it
        this._pending.delete(id);
        this._worker?.terminate();
        this._worker = null;
        resolve(null);
      }, opts.budgetMs + 4000);
      this._pending.set(id, (r) => { clearTimeout(timer); resolve(r === WORKER_FAILED ? r : r && !r.error ? r : null); });
      w.postMessage({ id, ...opts });
    });
  }

  // Generate in the worker if possible; otherwise on the main thread,
  // yielding between games so the page stays responsive.
  async request(opts) {
    if (!this.noWorker && this.opts.workerUrl) {
      const r = await this.viaWorker(opts);
      if (r !== WORKER_FAILED) return r;
      this.noWorker = true;
    }
    try { return await generateAsync(opts); } catch { return null; }
  }

  async fromCorpus(list, total) {
    const fresh = list.filter((p) => !this.recent.includes(p.fen));
    const pool = fresh.length ? fresh : list;
    return { puzzle: pool[Math.floor(Math.random() * pool.length)], total };
  }

  async next() {
    const token = (this._token = Symbol());
    this.busy(true);
    const feature = this.mode === 'odd' ? (this.$('[data-odd]').value || ODD_ORDER[Math.floor(Math.random() * ODD_ORDER.length)]) : null;
    let result = null, source = null;
    const live = this.mode === 'mate1' || LIVE_FEATURES.includes(feature);
    if (live) {
      this.say(this.mode === 'mate1' ? 'Playing random games until somebody has a mate in one…' : 'Playing random games, looking for that kind of mate…');
      const r = await this.request(this.mode === 'mate1'
        ? { seed: randomSeed(), budgetMs: 1500, mode: 'mate1' }
        : { seed: randomSeed(), budgetMs: 2500, mode: 'feature', feature });
      if (r?.puzzle && validatePuzzle(r.puzzle).ok) { result = r.puzzle; source = { kind: 'live', games: r.games, ms: r.ms }; }
    }
    if (!result) {
      try {
        const c = await loadCorpus(this.opts.corpusUrl);
        const list = this.mode === 'mate1' ? c.mate1 : c.odd[feature];
        if (list?.length) {
          const pick = await this.fromCorpus(list);
          if (validatePuzzle(pick.puzzle).ok) { result = pick.puzzle; source = { kind: 'corpus', n: list.length, live }; }
        }
      } catch { /* fall through */ }
    }
    if (token !== this._token) return;
    this.busy(false);
    if (!result) { this.say('Could not set up a position. Try again?'); return; }
    this.load(result, source, feature);
  }

  load(p, source, feature) {
    this.puzzle = { ...p, feature };
    this.chess = new Chess(p.fen);
    this.start = p.fen;
    this.solved = false;
    this.hinted = false;
    this.recent = [p.fen, ...this.recent].slice(0, 30);
    this.board.setOrientation(this.chess.turn());
    const side = this.chess.turn() === 'w' ? 'White' : 'Black';
    const ask = feature ? ASK[feature] : 'Mate in one.';
    this.prompt(`${side} to move. ${ask}`);
    let src = '';
    if (source.kind === 'live') src = `Found just now after ${source.games} random game${source.games === 1 ? '' : 's'} from the starting position (${(source.ms / 1000).toFixed(1)} s).`;
    else if (source.kind === 'corpus') src = source.live ? `Nothing turned up in time, so this one is from a set of ${source.n} found the same way ahead of time.` : `Mates like this turn up rarely in random games, so this one is from a set of ${source.n} collected ahead of time the same way.`;
    else if (source.kind === 'yours') src = 'Your position.';
    if (p.mates.length > 1) src += ' Two different moves mate here; either counts.';
    this.$('[data-source]').textContent = src;
    this.say('');
    this.render();
  }

  // ---------------------------------------------------------- moves

  onMove(m) {
    let move;
    try { move = this.chess.move(m); } catch { this.render(); return; }
    const anim = { from: move.from, to: move.to };
    if (this.puzzle && !this.solved) {
      if (this.puzzle.mates.includes(uci(move))) {
        this.solved = true;
        const others = this.puzzle.san.filter((s) => s !== move.san);
        this.say(`${move.san}. Checkmate.${others.length ? ` (${others.join(', ')} also mates.)` : ''} You can keep moving both sides, or get a new position.`, 'good');
        this.render(anim);
        return;
      }
      this.say(this.chess.inCheck() ? `${move.san} is check, but the king gets out.` : `${move.san} is legal, but it isn't mate.`, 'bad');
      this.locked = true;
      this.render(anim, { wrong: move.to });
      setTimeout(() => {
        this.chess.undo();
        this.locked = false;
        this.render({ from: move.to, to: move.from });
      }, 1000);
      return;
    }
    this.render(anim);
    this.sayResult();
  }

  sayResult() {
    const c = this.chess;
    if (c.isCheckmate()) this.say('Checkmate.', 'good');
    else if (c.isStalemate()) this.say('Stalemate.');
    else if (c.isInsufficientMaterial()) this.say('Draw: not enough material to mate.');
    else if (c.isThreefoldRepetition()) this.say('Draw by repetition.');
    else if (c.isDraw()) this.say('Draw by the fifty-move rule.');
    else if (c.inCheck()) this.say('Check.');
    else this.say('');
  }

  hint() {
    if (!this.puzzle || this.solved) return;
    const from = this.puzzle.mates[0].slice(0, 2);
    const p = this.chess.get(from);
    this.hinted = true;
    this.say(`Look at the ${{ p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' }[p.type]} on ${from}.`);
    this.render(null, { hint: from });
  }

  solve() {
    if (!this.puzzle || this.solved) return;
    this.chess.load(this.start);
    const u = this.puzzle.mates[0];
    const move = this.chess.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
    this.solved = true;
    this.say(`The mate was ${move.san}.`);
    this.render({ from: move.from, to: move.to });
  }

  reset() {
    if (!this.start) return;
    this.chess.load(this.start);
    this.solved = false;
    this.locked = false;
    this.say('');
    this.render();
  }

  loadFen(fen) {
    const err = this.$('[data-fen-error]');
    const v = validateFen(fen.trim());
    if (!v.ok) { err.textContent = v.error; return; }
    let chess;
    try { chess = new Chess(fen.trim()); } catch (e) { err.textContent = e.message; return; }
    err.textContent = '';
    const mates = findMates(chess);
    if (mates.length) {
      this.load({ fen: chess.fen(), mates: mates.map(uci), san: mates.map((m) => m.san), unique: mates.length === 1 }, { kind: 'yours' }, null);
    } else {
      this.puzzle = null;
      this.chess = chess;
      this.start = chess.fen();
      this.solved = true;
      this.prompt(`${chess.turn() === 'w' ? 'White' : 'Black'} to move. No mate in one here; move freely.`);
      this.$('[data-source]').textContent = 'Your position.';
      this.render();
      this.sayResult();
    }
  }

  // ---------------------------------------------------------- view

  render(anim = null, extra = {}) {
    const c = this.chess;
    const hist = c.history({ verbose: true });
    const last = hist.at(-1);
    let check = null;
    if (c.inCheck()) {
      for (const row of c.board()) for (const s of row) if (s && s.type === 'k' && s.color === c.turn()) check = s.square;
    }
    this.board.set(c.board(), { last: last ? [last.from, last.to] : null, check, ...extra }, anim);
    this.$('.turn').className = 'turn ' + c.turn();
    this.root.dataset.fen = c.fen();
    this.root.dataset.solved = String(!!this.solved);
    // move list, numbered from the starting position
    const ol = this.$('.game-moves');
    const startNo = Number((this.start ?? c.fen()).split(' ')[5] || 1);
    const blackFirst = (this.start ?? '').split(' ')[1] === 'b';
    ol.innerHTML = '';
    let i = 0, no = startNo;
    if (blackFirst && hist.length) { ol.insertAdjacentHTML('beforeend', `<li><span>${no}…</span> ${hist[0].san}</li>`); i = 1; no++; }
    for (; i < hist.length; i += 2, no++) {
      ol.insertAdjacentHTML('beforeend', `<li><span>${no}.</span> ${hist[i].san}${hist[i + 1] ? ' ' + hist[i + 1].san : ''}</li>`);
    }
    const unsolved = this.puzzle && !this.solved;
    this.$('[data-a="hint"]').disabled = !unsolved;
    this.$('[data-a="solve"]').disabled = !unsolved;
    this.$('[data-a="reset"]').disabled = !hist.length;
  }

  prompt(t) { this.$('[data-prompt]').textContent = t; }
  say(t, tone = '') { const f = this.$('[data-feedback]'); f.textContent = t; f.dataset.tone = tone; }
  busy(on) {
    this.locked = on;
    this.root.classList.toggle('is-busy', on);
    for (const b of this.root.querySelectorAll('.game-actions button')) if (on) b.disabled = true;
    if (!on) { this.$('[data-a="next"]').disabled = false; this.render(); }
  }

  bind() {
    this.root.addEventListener('click', (e) => {
      const tab = e.target.closest('[data-mode]');
      if (tab && tab.dataset.mode !== this.mode) {
        this.mode = tab.dataset.mode;
        for (const t of this.root.querySelectorAll('[data-mode]')) t.setAttribute('aria-selected', String(t === tab));
        this.$('.odd-pick').hidden = this.mode !== 'odd';
        this.next();
        return;
      }
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'flip') this.board.flip();
      if (a === 'hint') this.hint();
      if (a === 'solve') this.solve();
      if (a === 'reset') this.reset();
      if (a === 'next') this.next();
    });
    this.$('[data-odd]').addEventListener('change', () => this.next());
    this.$('[data-fen-form]').addEventListener('submit', (e) => {
      e.preventDefault();
      this.loadFen(new FormData(e.target).get('fen') || '');
    });
    this.root.querySelector('[role="tablist"]').addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const tabs = [...this.root.querySelectorAll('[data-mode]')];
      const i = tabs.indexOf(document.activeElement);
      const n = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      n.focus(); n.click();
    });
  }
}

export function mountChess(root, opts) { return new ChessApp(root, opts); }
