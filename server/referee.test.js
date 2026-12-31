import test from 'node:test';
import assert from 'node:assert/strict';
import rules from '../2048/game.js';
import { startGame, play as playAll, judge, result, RefereeError, HELD, SCRIPTED } from './referee.js';

const { Game } = rules;
const play = (...args) => playAll(...args).state;
const FULL = { L: 'left', R: 'right', U: 'up', D: 'down' };
const DIRECTIONS = Object.keys(FULL);
const TILES = [[0, 0, 2], [3, 3, 4]];

// A page playing against the referee, sending presses in groups of 10.
function session({ choose, gap, tool = false, now = 0, limit = 600, hide }) {
  let state = startGame({ tiles: TILES, tool }, now);
  let draws = state.draws.slice();
  const game = new Game(() => draws.shift() / 2 ** 32);
  draws = state.draws.slice();
  game.load({ values: [[2, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 4]], score: 0, keepPlaying: true });
  let out = [];
  let from = 0;
  const send = () => {
    state = play(state, { from, presses: out, score: game.score }, now);
    from += out.length;
    out = [];
    draws = state.draws.slice();
  };
  for (let i = 0; i < limit && !game.over; i++) {
    const key = choose(game);
    const wait = Math.round(gap(game, i));
    const [sentGap, flags] = hide ? hide(wait) : [wait, 0];
    now += wait;
    game.move(FULL[key]);
    out.push([key, i ? sentGap : null, flags]);
    if (out.length === 10) send();
  }
  send();
  return { state, game, now };
}

const canMove = (game, d) => {
  const copy = new Game();
  copy.load({ ...game.save(), keepPlaying: true });
  return Boolean(copy.move(FULL[d]));
};

const anyMove = (game) => {
  const possible = DIRECTIONS.filter((d) => canMove(game, d));
  return possible[Math.floor(Math.random() * possible.length)];
};

// Tries every move with a few random games, so it lasts long enough to be judged.
const smart = (game) => {
  let best = null;
  let most = -1;
  for (const d of DIRECTIONS.filter((each) => canMove(game, each))) {
    let moves = 0;
    for (let n = 0; n < 6; n++) {
      const copy = new Game();
      copy.load({ ...game.save(), keepPlaying: true });
      copy.move(FULL[d]);
      for (let i = 0; i < 150 && !copy.over; i++) {
        if (copy.move(Object.values(FULL)[Math.floor(Math.random() * 4)])) moves++;
      }
    }
    if (moves > most) [best, most] = [d, moves];
  }
  return best;
};

// Some games end early by bad luck. Those are too short to be judged.
function longSession(options) {
  for (;;) {
    const played = session(options);
    if (played.state.moves > 400) return played;
  }
}

test('page and referee agree on the whole game', () => {
  for (let i = 0; i < 30; i++) {
    const { state, game } = session({ choose: () => DIRECTIONS[Math.floor(Math.random() * 4)], gap: () => 300 });
    assert.deepEqual(state.values, game.values());
    assert.equal(result(state).score, game.score);
    assert.equal(state.over, game.over);
  }
});

test('false claims are refused', () => {
  const state = startGame({ tiles: TILES }, 0);
  const refuse = (request) => assert.throws(() => play(state, request, 1000), RefereeError);
  refuse({ from: 0, presses: [['L', null, 0]], score: 5000 });
  refuse({ from: 3, presses: [], score: 0 });
  refuse({ from: 0, presses: [['X', null, 0]], score: 0 });
  refuse({ from: 0, presses: [['L', -5, 0]], score: 0 });
  refuse({ from: 0, presses: [['L', NaN, 0]], score: 0 });
  refuse({ from: 0, presses: [['toString', 1, 0]], score: 0 });
  refuse({ from: 0, presses: 'LLL', score: 0 });
  refuse({ from: 0, presses: Array(601).fill(['L', 1, 0]), score: 0 });
  for (const tiles of [null, [], [[0, 0, 2]], [[0, 0, 2], [0, 0, 2]], [[0, 0, 1024], [1, 1, 2]], [[4, 0, 2], [1, 1, 2]], [1, 2]]) {
    assert.throws(() => startGame({ tiles }, 0), RefereeError);
  }
});

test('nobody can play further than the tiles they were given', () => {
  const { state } = session({ choose: anyMove, gap: () => 300, limit: 20 });
  const presses = [];
  for (let i = 0; i < 100; i++) presses.push(['L', 300, 0], ['U', 300, 0], ['R', 300, 0], ['D', 300, 0]);
  assert.throws(() => play(state, { from: state.presses, presses, score: 0 }, 1e6), RefereeError);
});

test('presses that arrive twice count once', () => {
  const start = startGame({ tiles: TILES }, 0);
  const first = { from: 0, presses: [['R', null, 0], ['L', 300, 0]] };
  const find = (request, state) => {
    for (let score = 0; score <= 40; score += 4) {
      try { return play(state, { ...request, score }, 5000); } catch { /* try the next score */ }
    }
    throw new Error('no score fits');
  };
  const once = find(first, start);
  const twice = play(once, { ...first, score: once.score }, 5000);
  assert.deepEqual([twice.values, twice.presses, twice.moves], [once.values, once.presses, once.moves]);
  const more = find({ from: 0, presses: [...first.presses, ['U', 300, 0]] }, once);
  assert.equal(more.presses, 3);
});

test('a bot that hides its speed is caught by the server clock', () => {
  const state = startGame({ tiles: TILES }, 0);
  const claimed = [['L', null, 0], ['R', 9000, 0], ['L', 9000, 0]];
  let next;
  for (let score = 0; score <= 40 && !next; score += 4) {
    try { next = play(state, { from: 0, presses: claimed, score }, 100); } catch { /* try the next score */ }
  }
  assert.equal(judge(next).automated, true);
  assert.equal(judge(next).signs.badClock, true);
});

test('bots are flagged, people are not', () => {
  const bot = longSession({ choose: smart, gap: () => 150 + 300 * Math.random(), limit: 500 });
  assert.equal(judge(bot.state).automated, true);
  const person = longSession({
    choose: (game) => (Math.random() < 0.05 ? 'U' : smart(game)),
    gap: () => 300 * Math.exp(0.6 * (Math.random() + Math.random() + Math.random() - 1.5) * 2) + (Math.random() < 0.06 ? 3000 : 0),
  });
  assert.equal(judge(person.state).automated, false);
  assert.equal(judge(session({ choose: anyMove, gap: () => 900, tool: true, limit: 5 }).state).automated, true);
});

test('presses made by code in the page are flagged', () => {
  let state = startGame({ tiles: TILES }, 0);
  for (let i = 0; i < 5; i++) {
    for (let score = 0; score <= 80; score += 4) {
      try { state = play(state, { from: i, presses: [['LRUD'[i % 4], 900, SCRIPTED]], score }, 1e6); break; } catch { /* next */ }
    }
  }
  assert.equal(state.presses, 5);
  assert.equal(judge(state).automated, true);
});

test('claiming that keys were held or not timed does not hide a bot', () => {
  const bot = { choose: smart, gap: () => 100, limit: 500 };
  assert.equal(judge(longSession({ ...bot, hide: () => [null, 0] }).state).automated, true);
  const held = longSession({ ...bot, hide: (wait) => [wait, HELD] }).state;
  assert.equal(judge(held).automated, true);
});
