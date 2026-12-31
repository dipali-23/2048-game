// Draws the board and handles input. The rules live in game.js.
(function () {
  const { Game } = window.Game2048;
  const SLIDE_MS = 110; // keep in sync with --slide in style.css
  const SWIPE_PX = 30;
  const STATE_KEY = '2048-state';
  const BEST_KEY = '2048-best';
  const ONLINE_KEY = '2048-online'; // the best game not sent to the leaderboard yet

  const boardEl = document.getElementById('board');
  const tilesEl = document.getElementById('tiles');
  const scoreEl = document.getElementById('score');
  const bestEl = document.getElementById('best');
  const overlayEl = document.getElementById('overlay');
  const messageEl = document.getElementById('message');
  const continueBtn = document.getElementById('continue');
  const retryBtn = document.getElementById('retry');
  const rulesEl = document.getElementById('rules');
  const dialogs = [...document.querySelectorAll('dialog')];

  // localStorage can be unavailable (e.g. blocked by the browser).
  const storage = {
    get(key) {
      try {
        return JSON.parse(localStorage.getItem(key));
      } catch {
        return null;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
      } catch {
        // The game still works, it just won't be remembered.
      }
    },
  };

  let referee = null;
  const game = new Game(() => (referee ? referee.random() : Math.random()));
  let best = Number(storage.get(BEST_KEY)) || 0;
  let leaderboard;

  // ---------- Leaderboard ----------
  // Only games checked by the referee count. Bots can still play for themselves.

  let removed = false; // this game's score was deleted from the leaderboard

  function saveGame() {
    storage.set(STATE_KEY, { ...game.save(), referee: referee.save(), removed });
  }

  function getResults() {
    const { name, ...sent } = storage.get('leaderboard-sent')?.scores || {};
    let online = storage.get(ONLINE_KEY);
    if (!online?.ticket || online.score <= (sent.score || 0)) online = null;
    const counts = referee.id && referee.ended !== 'refused' && !referee.automated && !removed;
    if (counts && referee.score > (online?.score || sent.score || 0)) {
      online = { score: referee.score, ticket: referee.ticket() };
      storage.set(ONLINE_KEY, online);
    }
    if (online) return [{ path: 'scores', values: { score: online.score }, submit }];
    return sent.score ? [{ path: 'scores', values: sent }] : [];
  }

  async function submit(login) {
    const { score, ticket } = storage.get(ONLINE_KEY);
    const entry = await referee.submit(ticket, login);
    if (storage.get(ONLINE_KEY)?.score === score) storage.set(ONLINE_KEY, null);
    return entry;
  }

  // Why the current game (or the rest of it) isn't on the leaderboard.
  function getNote() {
    if (referee.starting) return '';
    if (referee.automated) return "This game looks automated, so it won't be added to the leaderboard.";
    if (removed) return "This game's score was removed from the leaderboard. A new game will count.";
    if (!referee.ended) return '';
    if (referee.ended === 'offline' && referee.score) {
      return `The connection was lost, so only your first ${referee.score.toLocaleString()} points count for the leaderboard.`;
    }
    if (referee.ended === 'offline') {
      return "There was no connection when this game started, so it won't be added to the leaderboard.";
    }
    return "This game couldn't be checked, so it won't be added to the leaderboard. A new game will count.";
  }

  function updateNote() {
    const text = getNote();
    for (const note of document.querySelectorAll('.game-note')) {
      note.hidden = !text;
      note.textContent = text;
    }
  }

  const tileEls = new Map(); // tile id -> element
  let pending = null; // second half of the current move animation

  // ---------- Drawing ----------

  function setValue(el, value) {
    el.dataset.value = value;
    el.dataset.digits = String(value).length;
    el.firstChild.textContent = value;
  }

  function setPosition(el, { row, col }) {
    el.style.setProperty('--row', row);
    el.style.setProperty('--col', col);
  }

  function createTile(tile) {
    const el = document.createElement('div');
    el.className = 'tile is-new';
    el.appendChild(document.createElement('div')).className = 'tile-face';
    setValue(el, tile.value);
    setPosition(el, tile);
    tilesEl.appendChild(el);
    tileEls.set(tile.id, el);
  }

  function pop(el) {
    el.classList.remove('is-new', 'is-merged');
    void el.offsetWidth; // restart the animation
    el.classList.add('is-merged');
  }

  function finishPending() {
    if (!pending) return;
    clearTimeout(pending.timer);
    const { finish } = pending;
    pending = null;
    finish();
  }

  function drawAll() {
    if (pending) clearTimeout(pending.timer);
    pending = null;
    tilesEl.replaceChildren();
    tileEls.clear();
    game.tiles().forEach(createTile);
    updateInfo();
    updateOverlay();
  }

  function animateMove({ merges, added }) {
    // 1. Slide everything, including tiles about to be absorbed.
    for (const tile of game.tiles()) {
      const el = tileEls.get(tile.id);
      if (el) setPosition(el, tile);
    }
    for (const merge of merges) setPosition(tileEls.get(merge.absorbedId), merge);

    // 2. Then show merged values and the new tile.
    const finish = () => {
      for (const merge of merges) {
        tileEls.get(merge.absorbedId).remove();
        tileEls.delete(merge.absorbedId);
        const el = tileEls.get(merge.id);
        setValue(el, merge.value);
        pop(el);
      }
      if (added) createTile(added);
      updateOverlay();
      if (game.over) leaderboard.gameOver();
    };
    pending = { finish, timer: setTimeout(finishPending, SLIDE_MS) };
  }

  function updateInfo() {
    if (game.score > best) {
      best = game.score;
      storage.set(BEST_KEY, best);
    }
    scoreEl.textContent = game.score;
    bestEl.textContent = best;
    const rows = game.values().map((row) => row.map((v) => v || 'empty').join(', '));
    boardEl.setAttribute('aria-label', `2048 board. ${rows.join('; ')}`);
    updateNote();
  }

  function updateOverlay() {
    const paused = game.isPaused();
    overlayEl.hidden = !paused;
    if (!paused) return;
    messageEl.textContent = game.over ? 'Game over' : 'You made 2048!';
    continueBtn.hidden = game.over;
    (game.over ? retryBtn : continueBtn).focus({ preventScroll: true });
  }

  // ---------- Actions ----------

  let queued = []; // presses made before the referee answered

  function press(direction, { isTrusted: trusted, repeat: held = false }) {
    if (game.isPaused()) return;
    const time = performance.now();
    if (referee.starting) queued.push({ direction, time, trusted, held });
    else move({ direction, time, trusted, held });
  }

  function move({ direction, ...details }) {
    if (game.isPaused()) return;
    finishPending(); // fast key presses skip the rest of the last animation
    const result = game.move(direction);
    referee.press({
      ...details,
      key: direction[0].toUpperCase(),
      moved: Boolean(result),
      score: game.score,
    });
    if (result) {
      animateMove(result);
      updateInfo();
    }
    saveGame();
  }

  async function connect() {
    queued = [];
    const tiles = game.tiles().map(({ row, col, value }) => [row, col, value]);
    if (!(await referee.start(tiles))) return;
    const waiting = queued;
    queued = [];
    waiting.forEach(move);
  }

  function newGame() {
    getResults(); // keep a good score even if the game wasn't finished
    leaderboard.sync();
    const old = referee;
    referee = null; // the two starting tiles don't come from the referee
    game.reset();
    referee = old;
    removed = false;
    connect();
    saveGame();
    drawAll();
  }

  // ---------- Input ----------

  const KEYS = {
    ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down',
    KeyA: 'left', KeyD: 'right', KeyW: 'up', KeyS: 'down',
  };

  document.addEventListener('keydown', (event) => {
    if (dialogs.some((dialog) => dialog.open)) return; // don't move tiles behind a window
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const direction = KEYS[event.code];
    if (!direction) return;
    event.preventDefault(); // stop the page from scrolling
    press(direction, event);
  });

  let swipeStart = null;

  boardEl.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.target.closest('button')) return;
    swipeStart = { x: event.clientX, y: event.clientY };
  });

  window.addEventListener('pointermove', (event) => {
    if (!swipeStart || !event.isPrimary) return;
    const dx = event.clientX - swipeStart.x;
    const dy = event.clientY - swipeStart.y;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_PX) return;
    swipeStart = null; // one move per swipe
    if (Math.abs(dx) > Math.abs(dy)) press(dx > 0 ? 'right' : 'left', event);
    else press(dy > 0 ? 'down' : 'up', event);
  });

  for (const type of ['pointerup', 'pointercancel']) {
    window.addEventListener(type, () => { swipeStart = null; });
  }

  document.getElementById('new-game').addEventListener('click', newGame);
  retryBtn.addEventListener('click', newGame);
  continueBtn.addEventListener('click', () => {
    game.keepPlaying = true;
    saveGame();
    updateOverlay();
  });

  document.getElementById('how-to').addEventListener('click', () => rulesEl.showModal());
  for (const dialog of dialogs) {
    dialog.addEventListener('click', (event) => {
      // Clicks on the dimmed background land on the dialog itself, outside its box.
      if (event.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      const inside =
        event.clientX >= box.left && event.clientX <= box.right &&
        event.clientY >= box.top && event.clientY <= box.bottom;
      if (!inside) dialog.close();
    });
  }

  // ---------- Start ----------

  const saved = storage.get(STATE_KEY);
  const continued = game.load(saved); // keeps the fresh game if nothing was saved
  removed = Boolean(continued && saved.removed);
  referee = window.Referee.create(continued ? saved.referee : null, () => {
    saveGame();
    updateNote();
  });
  // Nothing was played yet, so it can still be connected.
  if (!continued || (!game.score && !referee.id && game.tiles().length === 2)) connect();
  drawAll();
  leaderboard = window.Leaderboard.create({
    storage,
    getResults,
    getBoard: () => ({ path: 'scores', sortBy: 'score', direction: 'desc' }),
    formatResult: ({ score }) => Number(score).toLocaleString(),
    onRemoved({ score }) {
      storage.set(ONLINE_KEY, null);
      // The game that made the deleted score may still be on the board.
      if (referee.score >= score) {
        removed = true;
        saveGame();
      }
    },
  });
})();
