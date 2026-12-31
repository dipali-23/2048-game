// Looks for signs in the timing that a game is being played by a program, not a
// person. It can't catch everything: when unsure, it trusts the player.
const BLOCK = 100; // presses are judged in groups of this size
const MIN_BLOCKS = 3; // shorter games are never judged by how they are played
const MIN_SCRIPTED = 5; // presses made by code in the page
const MAX_GAP_MS = 60000; // longer breaks don't count as playing time

// Signs in one group of presses. One alone can happen to a person, two rarely do.
function findSigns(gaps, wasted) {
  const sorted = [...gaps].sort((a, b) => a - b);
  const at = (part) => sorted[Math.floor((sorted.length - 1) * part)];
  const median = Math.max(1, at(0.5));
  return {
    even: (at(0.75) - at(0.25)) / median < 0.15, // people don't keep a perfect rhythm
    noPauses: at(1) < median * 3, // people stop to think
    fast: median < 90, // more than 11 presses a second
    noMistakes: wasted === 0, // people sometimes press a direction that does nothing
  };
}

const count = (value) => (Number.isFinite(value) && value > 0 ? value : 0);

export class FairPlay {
  // `saved` continues an earlier game. `isTool` says if the browser is run by a program.
  constructor(saved, isTool = false) {
    const old = saved || {};
    this.moves = Math.floor(count(old.moves));
    this.ms = count(old.ms);
    this.tool = Boolean(old.tool);
    this.scripted = count(old.scripted);
    this.blocks = count(old.blocks);
    this.badBlocks = count(old.badBlocks);
    this.gaps = Array.isArray(old.gaps) ? old.gaps.map(count).slice(0, BLOCK - 1) : [];
    this.wasted = count(old.wasted);
    this.isTool = isTool;
    this.last = null; // time of the last press
  }

  // Call for every press. `moved` is false if it changed nothing in the game.
  // `held` is for the repeats a keyboard sends while a key is held down.
  press({ time, trusted, moved, held = false }) {
    if (moved) this.moves++;
    if (this.isTool) this.tool = true;
    if (!trusted) this.scripted++;

    const gap = this.last === null ? null : Math.min(MAX_GAP_MS, Math.max(0, time - this.last));
    this.last = time;
    if (gap === null) return;
    this.ms += gap;
    if (held) return; // these are perfectly even for everyone

    this.gaps.push(Math.round(gap));
    if (!moved) this.wasted++;
    if (this.gaps.length < BLOCK) return;
    const signs = Object.values(findSigns(this.gaps, this.wasted)).filter(Boolean).length;
    this.blocks++;
    if (signs >= 2) this.badBlocks++;
    this.gaps = [];
    this.wasted = 0;
  }

  get seconds() {
    return Math.floor(this.ms / 1000);
  }

  get automated() {
    return this.tool || this.scripted >= MIN_SCRIPTED ||
      (this.badBlocks >= MIN_BLOCKS && this.badBlocks >= this.blocks / 2);
  }

  save() {
    const { moves, ms, tool, scripted, blocks, badBlocks, gaps, wasted } = this;
    return { moves, ms: Math.round(ms), tool, scripted, blocks, badBlocks, gaps, wasted };
  }
}
