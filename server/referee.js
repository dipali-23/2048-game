// Replays a 2048 game move by move, so its score can be trusted.
// No network or storage code here, so it can be tested in Node.
import rules from '../2048/game.js';
import { FairPlay } from './fairplay.js';

const { Game } = rules;
const NAMES = { L: 'left', R: 'right', U: 'up', D: 'down' };
const AHEAD = 40; // tiles the page knows in advance, so it never waits for the server
const MAX_PRESSES = 600; // in one request
const CLOCK_SLACK_MS = 5000;
const RANGE = 2 ** 32;

// Bits sent with each press.
export const HELD = 1;
export const SCRIPTED = 2;

export class RefereeError extends Error {}

function check(condition, message) {
  if (!condition) throw new RefereeError(message);
}

const randomNumbers = (count) => [...crypto.getRandomValues(new Uint32Array(count))];

// Each tile uses two random numbers: where it goes, and whether it's a 2 or a 4.
function deal(state) {
  state.draws.push(...randomNumbers(AHEAD * 2 - state.draws.length));
}

// `tiles` are the two starting tiles, chosen by the page: [[row, col, value], ...]
export function startGame({ tiles, tool }, now) {
  check(Array.isArray(tiles) && tiles.length === 2, 'bad start');
  const values = Array.from({ length: 4 }, () => [0, 0, 0, 0]);
  for (const tile of tiles) {
    const [row, col, value] = Array.isArray(tile) ? tile : [];
    check([0, 1, 2, 3].includes(row) && [0, 1, 2, 3].includes(col), 'bad start');
    check((value === 2 || value === 4) && !values[row][col], 'bad start');
    values[row][col] = value;
  }
  const state = {
    values,
    start: tiles.map(([row, col, value]) => `${row * 4 + col}+${value}`).join(' '),
    score: 0,
    presses: 0,
    moves: 0,
    draws: [],
    started: now,
    fair: new FairPlay(null, Boolean(tool)).save(),
    tool: Boolean(tool),
    badClock: false,
    untimed: 0,
    lastKey: null,
  };
  deal(state);
  return state;
}

// Returns the new state, and a recording of the new presses: key, wait in ms,
// and the new tile (cell 0-15, then 2 or 4), like "L320:7+2". `from` is how many presses came before these ones, so
// presses that arrive twice (after a lost reply) are only counted once.
export function play(old, { from, presses, score }, now) {
  check(Number.isInteger(from) && from >= 0 && Array.isArray(presses), 'bad request');
  check(presses.length <= MAX_PRESSES && from <= old.presses, 'presses missing');
  const state = structuredClone(old);
  const fresh = presses.slice(state.presses - from);

  const game = new Game(() => {
    check(state.draws.length, 'too far ahead');
    return state.draws.shift() / RANGE;
  });
  state.draws = old.draws.slice(); // creating the game used some up
  game.load({ values: state.values, score: state.score, won: false, keepPlaying: true });

  const fair = new FairPlay(state.fair, state.tool);
  const log = [];
  let time = 0;
  fair.last = state.presses ? 0 : null;

  for (const press of fresh) {
    const [key, gap, flags] = Array.isArray(press) ? press : [];
    check(Object.hasOwn(NAMES, key) && Number.isInteger(flags), 'bad press');
    check(gap === null || (Number.isFinite(gap) && gap >= 0), 'bad press');
    check(!game.over, 'game is over');
    if (gap === null) {
      fair.last = null; // the page was opened again
      state.untimed++;
    } else time += gap;

    const change = game.move(NAMES[key]);
    fair.press({
      time,
      trusted: !(flags & SCRIPTED),
      moved: Boolean(change),
      held: Boolean(flags & HELD) && key === state.lastKey, // a held key repeats itself
    });
    state.lastKey = key;
    const tile = change ? `:${change.added.row * 4 + change.added.col}+${change.added.value}` : '';
    log.push(`${key}${gap === null ? '' : Math.round(gap)}${flags & HELD ? 'h' : ''}${tile}`);
  }

  state.presses += fresh.length;
  state.values = game.values();
  state.score = game.score;
  state.over = game.over;
  state.fair = fair.save();
  state.moves = fair.moves;
  // Someone who claims to have played for longer than the game has existed is lying.
  if (fair.ms > now - state.started + CLOCK_SLACK_MS) state.badClock = true;
  // Both sides must agree, unless the server has already seen later presses.
  if (from + presses.length === state.presses) check(score === state.score, 'different score');
  deal(state);
  return { state, log: log.join(' ') };
}

export function judge(state) {
  const fair = new FairPlay(state.fair);
  // Nobody opens the page again every few presses.
  const noTiming = state.untimed >= 10 && state.untimed > state.presses / 10;
  return {
    automated: fair.automated || state.badClock || noTiming,
    signs: {
      tool: state.tool,
      scripted: fair.scripted,
      badClock: state.badClock,
      noTiming,
      badBlocks: fair.badBlocks,
      blocks: fair.blocks,
    },
  };
}

export function result(state) {
  return { score: state.score, moves: state.moves, seconds: Math.floor(state.fair.ms / 1000) };
}
