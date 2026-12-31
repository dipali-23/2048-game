// Connects a game to the referee (see server/), which deals the new tiles and
// checks every move. Only games it has checked can go on the leaderboard.
// Without a connection the game still works, but doesn't count.
(function () {
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  const SERVER = local ? 'http://localhost:8787' : 'https://game-referee.ddshan.workers.dev';
  const GROUP = 10; // presses sent together
  const MAX_WAITING = 500; // presses not sent yet
  const START_TIMEOUT_MS = 3000;
  const TIMEOUT_MS = 10000;
  const RANGE = 2 ** 32;
  const HELD = 1;
  const SCRIPTED = 2;

  // The referee said no, so sending the same thing again won't help.
  class RefusedError extends Error {}

  async function post(action, body, timeout = TIMEOUT_MS) {
    const response = await fetch(`${SERVER}/${action}`, {
      method: 'POST',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    const answer = await response.json();
    if (response.status === 409) throw new RefusedError(answer.error);
    if (!response.ok) throw new Error(answer.error || `Referee: ${response.status}`);
    return answer;
  }

  // `saved` continues an earlier game. `onChange` runs when something should be
  // saved or shown.
  function create(saved, onChange) {
    let data = saved || { ended: 'unknown' };
    let starting = false;
    let sending = null; // the request on its way
    let last = null; // time of the last press

    // Why this game doesn't count from here on: 'unknown', 'offline' or 'refused'.
    function end(reason) {
      data.ended = reason;
      data.draws = [];
    }

    function receive(game, answer) {
      game.waiting.splice(0, answer.presses - game.sent);
      game.sent = Math.max(game.sent, answer.presses);
      game.automated = answer.automated;
      // The page may be a few moves ahead of what the referee has seen.
      if (!game.ended) game.draws = answer.draws.slice((game.moves - answer.moves) * 2);
    }

    // A copy, because the player can go on while it's being sent.
    const ticket = () => ({
      id: data.id,
      from: data.sent,
      presses: data.waiting.slice(),
      score: data.score,
    });

    // One request at a time, so presses arrive in order.
    async function inTurn(task) {
      while (sending) await sending.catch(() => {});
      sending = task();
      try {
        return await sending;
      } finally {
        sending = null;
      }
    }

    function sendPresses() {
      const game = data;
      return inTurn(async () => {
        if (!game.waiting.length) return;
        try {
          receive(game, await post('play', ticket()));
        } catch (error) {
          if (!(error instanceof RefusedError)) throw error;
          if (game === data) end('refused');
        }
        if (game === data) onChange();
      });
    }

    return {
      get starting() { return starting; },
      get ended() { return data.ended; },
      get automated() { return Boolean(data.automated); },
      get score() { return data.score || 0; },
      get id() { return data.id; },
      save: () => data,
      ticket,

      // Resolves once the first moves can be played, connected or not.
      async start(tiles) {
        const game = { id: null, draws: [], sent: 0, waiting: [], moves: 0, score: 0, ended: null };
        data = game;
        last = null;
        starting = true;
        try {
          const tool = navigator.webdriver === true || /Headless/i.test(navigator.userAgent);
          const answer = await post('start', { tiles, tool }, START_TIMEOUT_MS);
          game.id = answer.id;
          game.draws = answer.draws;
        } catch (error) {
          console.warn('Playing without the referee:', error);
          game.ended = 'offline';
        }
        if (game !== data) return false; // another game was started meanwhile
        starting = false;
        onChange();
        return true;
      },

      random() {
        if (data.draws?.length) return data.draws.shift() / RANGE;
        if (!data.ended && !starting && data.id) end('offline'); // too long without a connection
        return Math.random();
      },

      // Call after every press, with the score it led to.
      press({ key, time, held, trusted, moved, score }) {
        if (data.ended) return;
        const gap = last === null ? null : Math.max(0, Math.round(time - last));
        last = time;
        data.waiting.push([key, gap, (held ? HELD : 0) | (trusted ? 0 : SCRIPTED)]);
        data.score = score;
        if (moved) data.moves++;
        if (data.waiting.length >= MAX_WAITING) end('offline');
        else if (data.waiting.length % GROUP === 0 && !sending) {
          sendPresses().catch((error) => console.warn('Moves not sent yet:', error));
        }
      },

      // Asks the referee to put a checked game on the leaderboard.
      // Returns the entry it saved, or null if it refused.
      submit(old, login) {
        return inTurn(async () => {
          const game = data;
          const current = old.id === game.id;
          try {
            const answer = await post('submit', { ...(current ? ticket() : old), ...login });
            if (current && game === data) {
              receive(game, answer);
              if (answer.refused === 'removed') end('refused');
              onChange();
            }
            return answer.entry || null;
          } catch (error) {
            if (!(error instanceof RefusedError)) throw error;
            if (current && game === data) {
              end('refused');
              onChange();
            }
            return null;
          }
        });
      },
    };
  }

  window.Referee = { create };
})();
