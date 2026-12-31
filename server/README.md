# 2048 referee

Deals the tiles, replays every move and saves checked scores to Firebase.
Runs on Cloudflare Workers. The page talks to it through `2048/online.js`.

## Set up once

Run these in this folder:

1. `npx wrangler login`
2. In the Firebase console: Project settings > Service accounts > Generate new private key.
   Keep the file private: it gives full access to the database.
3. `npx wrangler deploy`, then put the address it prints in `SERVER` in `2048/online.js`.
4. `npx wrangler secret put FIREBASE_KEY < path/to/the-key.json`, then delete the file.
5. Publish `firestore.rules`.

## Looking at games

Each game sent to the leaderboard is in the `checks` list in Firestore, with the
verdict, the signs that were found, and a recording. `L320:7+2` means: left,
320 ms after the last press, and a new 2 in cell 7 (0 is top left, 15 is bottom right).
