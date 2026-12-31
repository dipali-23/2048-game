// The 2048 referee, running on Cloudflare Workers. It deals the tiles, replays
// every move, and is the only one allowed to put scores on the leaderboard.
import { DurableObject } from 'cloudflare:workers';
import { startGame, play, judge, result, RefereeError } from './referee.js';
import { getUser, read, save } from './firebase.js';

const KEEP_MS = 30 * 24 * 60 * 60 * 1000; // unused games are deleted after 30 days
const MAX_BODY = 50000;
const MAX_LOG = 900000; // Firestore allows about a million characters
const ID = /^[0-9a-f-]{36}$/;
// Only A-Z, like lower() in firestore.rules.
const nameKey = (name) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

const reply = (body, status = 200) =>
  Response.json(body, { status, headers: { 'access-control-allow-origin': '*' } });

export default {
  async fetch(request, env) {
    // The page sends plain text, so browsers don't ask for permission first.
    // That would double the number of requests.
    if (request.method !== 'POST') return reply({ error: 'not found' }, 404);
    try {
      const text = await request.text();
      if (text.length > MAX_BODY) return reply({ error: 'too big' }, 413);
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
      if (!body || typeof body !== 'object') return reply({ error: 'bad request' }, 400);

      const action = new URL(request.url).pathname.slice(1);
      if (!['start', 'play', 'submit'].includes(action)) return reply({ error: 'not found' }, 404);
      const id = action === 'start' ? crypto.randomUUID() : body.id;
      if (typeof id !== 'string' || !ID.test(id)) return reply({ error: 'bad request' }, 400);
      const { status, ...answer } = await env.GAMES.get(env.GAMES.idFromName(id))[action](body, id);
      return reply(answer, status);
    } catch (error) {
      console.error(error);
      return reply({ error: 'try again later' }, 503);
    }
  },
};

// One of these exists for each game.
export class GameRoom extends DurableObject {
  async start(body, id) {
    try {
      const state = startGame(body, Date.now());
      await this.keep(state);
      return { status: 200, id, draws: state.draws };
    } catch (error) {
      return refuse(error);
    }
  }

  async keep(state) {
    // Moving the alarm costs a write too, so it isn't done every time.
    if (!state.presses || state.presses - state.alarmAt > 200) {
      state.alarmAt = state.presses;
      await this.ctx.storage.setAlarm(Date.now() + KEEP_MS);
    }
    await this.ctx.storage.put('state', state);
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }

  async play(body) {
    try {
      const state = await this.update(body);
      return {
        status: 200,
        presses: state.presses,
        moves: state.moves,
        draws: state.draws,
        automated: judge(state).automated,
      };
    } catch (error) {
      return refuse(error);
    }
  }

  async update(body) {
    const old = await this.ctx.storage.get('state');
    if (!old) throw new RefereeError('unknown game');
    const { state, log } = play(old, body, Date.now());
    if (state.presses === old.presses) return old;
    await this.ctx.storage.put(`log:${String(old.presses).padStart(9, '0')}`, log);
    await this.keep(state);
    return state;
  }

  async submit(body) {
    let state;
    try {
      state = await this.update(body);
    } catch (error) {
      return refuse(error);
    }
    const { env } = this;
    const progress = {
      presses: state.presses,
      moves: state.moves,
      draws: state.draws,
      automated: judge(state).automated,
    };

    const uid = typeof body.token === 'string' ? await getUser(env, body.token) : null;
    if (!uid) return { status: 401, error: 'not signed in' };
    // A game belongs to the first player who sends it.
    if (state.uid && state.uid !== uid) return { status: 409, error: 'not your game' };

    const name = typeof body.name === 'string' ? body.name : '';
    if (!name || name.length > 12 || name.includes('/')) return { status: 400, error: 'bad name' };
    const [owner, entry] = await Promise.all([
      read(env, `names/${nameKey(name)}`),
      read(env, `scores/${uid}`),
    ]);
    if (owner?.values.uid !== uid) return { status: 403, error: 'not your nickname' };

    const { score, moves, seconds } = result(state);
    if (!score) return { ...progress, status: 200, refused: 'no score' };
    const removed = Boolean(state.savedOnline) && !entry; // the site owner deleted it
    const refused = progress.automated ? 'automated' : removed ? 'removed' : null;

    let saved = null;
    if (!refused) {
      const best = entry && entry.values.score >= score ? entry.values : { score, moves, seconds };
      saved = { score: best.score };
      if ('moves' in best) Object.assign(saved, { moves: best.moves, seconds: best.seconds });
      await save(env, `scores/${uid}`, { name, ...saved }, entry ? entry.version : null);
    }
    // Read it again: more moves may have arrived in the meantime.
    const latest = await this.ctx.storage.get('state');
    latest.uid = uid;
    if (saved) latest.savedOnline = true;
    await this.ctx.storage.put('state', latest);

    // For the site owner: what the referee saw, and a recording of the game.
    const parts = await this.ctx.storage.list({ prefix: 'log:' });
    const log = [...parts.values()].join(' ').slice(0, MAX_LOG);
    await save(env, `checks/${body.id}`, {
      uid, name, score, moves, seconds, log,
      verdict: refused || 'fine',
      ...judge(state).signs,
      start: state.start,
    }).catch((error) => console.error('Recording not saved:', error));
    return { ...progress, status: 200, refused, entry: saved };
  }
}

function refuse(error) {
  if (!(error instanceof RefereeError)) throw error;
  return { status: 409, error: error.message };
}
