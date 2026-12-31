// Run with: node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import { FairPlay } from './fairplay.js';

// Repeatable random numbers, so a test never fails by chance.
function seeded(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function play(presses, { gap, wasted = 0, trusted = true, held = false, tool = false }, random = seeded(1)) {
  const fair = new FairPlay(null, tool);
  let time = 1000;
  for (let i = 0; i < presses; i++) {
    time += gap(random, i);
    fair.press({ time, trusted, held, moved: random() >= wasted });
  }
  return fair;
}

// Uneven gaps around a usual speed, with a longer stop now and then.
const person = (usual, spread, pause) => (random) => {
  const normal = Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  return usual * Math.exp(spread * normal) + (random() < pause ? usual * (4 + 10 * random()) : 0);
};

test('people are not flagged: slow, quick, very quick, careful', () => {
  const people = [
    { gap: person(900, 0.6, 0.06), wasted: 0.03 },
    { gap: person(250, 0.4, 0.04), wasted: 0.06 },
    { gap: person(120, 0.3, 0.03), wasted: 0.1 },
    { gap: person(700, 0.5, 0.05), wasted: 0 }, // never presses a useless key
  ];
  for (const [n, style] of people.entries()) {
    for (let seed = 0; seed < 200; seed++) {
      assert.equal(play(1500, style, seeded(seed)).automated, false, `style ${n}, seed ${seed}`);
    }
  }
});

test('holding a key down is not flagged', () => {
  assert.equal(play(2000, { gap: () => 33, held: true }).automated, false);
});

test('bots are flagged: fast, evenly timed, random delays', () => {
  assert.equal(play(400, { gap: () => 15 }).automated, true);
  assert.equal(play(400, { gap: (random) => 500 + 20 * random() }).automated, true);
  assert.equal(play(400, { gap: (random) => 150 + 300 * random() }).automated, true);
});

test('short games are not judged by how they are played', () => {
  assert.equal(play(250, { gap: () => 15 }).automated, false);
});

test('automation tools and page scripts are flagged', () => {
  const slow = { gap: person(900, 0.6, 0.06), wasted: 0.03 };
  assert.equal(play(1, { ...slow, tool: true }).automated, true);
  assert.equal(play(4, { ...slow, trusted: false }).automated, false);
  assert.equal(play(5, { ...slow, trusted: false }).automated, true);
});

test('reloading the page does not clear what was seen', () => {
  let fair = new FairPlay();
  for (let i = 0; i < 450; i++) {
    if (i % 70 === 0) fair = new FairPlay(JSON.parse(JSON.stringify(fair.save())));
    fair.press({ time: i * 20, trusted: true, moved: true });
  }
  assert.equal(fair.moves, 450);
  assert.equal(fair.automated, true);
});

test('playing time ignores long breaks', () => {
  const fair = new FairPlay();
  for (const time of [0, 2000, 3600000]) fair.press({ time, trusted: true, moved: true });
  assert.equal(fair.seconds, 62);
});
