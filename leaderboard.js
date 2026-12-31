// Online top 10, stored in Firebase and shared by all games.
// The games work normally without it. Each game says what to save and show:
//   getResults()    the player's best results: [{ path, values, submit }]
//                   submit({ name, token }) is only for scores checked by a server:
//                   it returns the values that were saved, or null if refused
//   getBoard()      the list to show: { path, sortBy, direction }
//   formatResult()  the text shown next to a name
//   onRemoved()     optional: this player's entry was deleted from the database
(function () {
  // These values are public by design. firestore.rules is what protects the data.
  const CONFIG = {
    apiKey: 'AIzaSyCIaPJxOO0C5h4_zX7gbyGu7UXHNVQa390',
    authDomain: 'game-2048-ad4fe.firebaseapp.com',
    projectId: 'game-2048-ad4fe',
    storageBucket: 'game-2048-ad4fe.firebasestorage.app',
    messagingSenderId: '628092617039',
    appId: '1:628092617039:web:b2386681a9ab6e058a453a',
  };
  const SDK = 'https://www.gstatic.com/firebasejs/13.5.1';
  const TOP = 10;
  const CHECKED = ['scores']; // lists that only a server can add scores to
  const NAME_KEY = '2048-name';
  const SKIP_KEY = '2048-name-skipped';
  const SENT_KEY = 'leaderboard-sent'; // what was last saved online, by path
  const UID_KEY = 'leaderboard-uid'; // the user id that saved it
  const OWNED_KEY = 'leaderboard-names'; // nicknames reserved by this player
  // Keep in sync with firestore.rules.
  const NAME_PATTERN = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}_.-]*( [\p{L}\p{M}\p{N}_.-]+)*$/u;

  // ---------- Database ----------

  let connection = null;

  // Firebase is only downloaded when it's first needed.
  function connect() {
    connection ??= (async () => {
      const [appSdk, authSdk, dbSdk] = await Promise.all(
        ['app', 'auth', 'firestore-lite'].map((part) => import(`${SDK}/firebase-${part}.js`))
      );
      const app = appSdk.initializeApp(CONFIG);
      const auth = authSdk.getAuth(app);
      await auth.authStateReady();
      return { auth, authSdk, db: dbSdk.getFirestore(app), dbSdk };
    })().catch((error) => {
      connection = null; // try again next time
      throw error;
    });
    return connection;
  }

  async function fetchTop({ path, sortBy, direction }) {
    const { auth, db, dbSdk } = await connect();
    const { query, collection, orderBy, limit, getDocs } = dbSdk;
    const result = await getDocs(
      query(collection(db, path), orderBy(sortBy, direction), limit(TOP))
    );
    const uid = auth.currentUser?.uid;
    return result.docs.map((doc) => ({
      name: String(doc.data().name),
      values: doc.data(),
      mine: doc.id === uid,
    }));
  }

  async function signIn() {
    const { auth, authSdk, db, dbSdk } = await connect();
    if (!auth.currentUser) await authSdk.signInAnonymously(auth);
    return { uid: auth.currentUser.uid, db, dbSdk };
  }

  // Each player has one entry per list, stored under their anonymous user id.
  async function saveResult(path, entry) {
    const { uid, db, dbSdk } = await signIn();
    await dbSdk.setDoc(dbSdk.doc(db, path, uid), {
      ...entry,
      updatedAt: dbSdk.serverTimestamp(),
    });
    return uid;
  }

  // Scores checked by a server can't be written from here, only renamed.
  // Returns null if the entry was deleted.
  async function renameResult(path, { name }) {
    const { uid, db, dbSdk } = await signIn();
    const ref = dbSdk.doc(db, path, uid);
    if (!(await dbSdk.getDoc(ref)).exists()) return null;
    await dbSdk.updateDoc(ref, { name, updatedAt: dbSdk.serverTimestamp() });
    return uid;
  }

  async function getLogin() {
    const { uid } = await signIn();
    const { auth } = await connect();
    return { uid, token: await auth.currentUser.getIdToken() };
  }

  // Returns the user id, and whether this player has an entry in a list.
  async function findEntry(path) {
    const { uid, db, dbSdk } = await signIn();
    return { uid, exists: (await dbSdk.getDoc(dbSdk.doc(db, path, uid))).exists() };
  }

  // ---------- Nicknames ----------
  // Each nickname is reserved for one player, ignoring capital letters.

  // Only A-Z, because that is all lower() changes in firestore.rules.
  const nameKey = (name) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

  class NameTakenError extends Error {}

  // Throws NameTakenError if the nickname belongs to someone else.
  async function reserveName(name, isNew) {
    const { uid, db, dbSdk } = await signIn();
    const { doc, getDoc, setDoc, getDocs, query, collection, where, limit } = dbSdk;
    const ref = doc(db, 'names', nameKey(name));

    const isMine = async () => {
      const saved = await getDoc(ref);
      if (saved.exists() && saved.data().uid !== uid) throw new NameTakenError(name);
      return saved.exists() && saved.data().name === name;
    };
    if (await isMine()) return;

    if (isNew) {
      // Players from before nicknames were reserved may not have come back yet.
      const old = await getDocs(query(collection(db, 'scores'), where('name', '==', name), limit(2)));
      if (old.docs.some((entry) => entry.id !== uid)) throw new NameTakenError(name);
    }
    try {
      await setDoc(ref, { name, uid });
    } catch (error) {
      await isMine(); // someone may have taken it a moment ago
      throw error;
    }
  }

  async function releaseName(key) {
    const { db, dbSdk } = await signIn();
    await dbSdk.deleteDoc(dbSdk.doc(db, 'names', key)).catch((error) => {
      if (error.code !== 'permission-denied') throw error; // otherwise it isn't ours any more
    });
  }

  // ---------- Window ----------

  function create({ storage, getResults, getBoard, formatResult, onRemoved }) {
    const dialog = document.getElementById('leaderboard');
    const listEl = document.getElementById('leaderboard-list');
    const statusEl = document.getElementById('leaderboard-status');
    const form = document.getElementById('name-form');
    const input = document.getElementById('name-input');
    const playerEl = document.getElementById('player');
    const playerNameEl = document.getElementById('player-name');

    const saveBtn = form.querySelector('button');
    const errorEl = document.createElement('p');
    errorEl.className = 'name-error';
    errorEl.setAttribute('role', 'alert');
    form.append(errorEl);

    const getName = () => storage.get(NAME_KEY) || '';
    let queue = Promise.resolve();
    let latestRefresh = 0;
    let checkedRemoved = false;
    let nameTaken = false; // the saved nickname turned out to be someone else's

    // Runs one task at a time. A failure must not block later ones.
    function enqueue(task) {
      const result = queue.then(task);
      queue = result.catch(() => {});
      return result;
    }

    async function reserve(name, isNew) {
      await reserveName(name, isNew);
      const key = nameKey(name);
      const owned = storage.get(OWNED_KEY) || [];
      if (!owned.includes(key)) storage.set(OWNED_KEY, [...owned, key]);
    }

    // If the site owner deleted this player's entry, forget it. Otherwise the
    // browser would keep waiting for a score that beats the deleted one.
    async function checkRemoved() {
      if (!onRemoved || checkedRemoved) return;
      const { path } = getBoard();
      const { [path]: entry, ...others } = storage.get(SENT_KEY) || {};
      if (entry) {
        const { uid, exists } = await findEntry(path);
        if (!exists) {
          const sameUser = [null, uid].includes(storage.get(UID_KEY));
          storage.set(SENT_KEY, others);
          if (sameUser) onRemoved(entry); // with a new user id, it's just sent again
        }
      }
      checkedRemoved = true; // once per visit is enough
    }

    // Everything that should be online: this game's results, and what was
    // already sent for the other games, in case the nickname changed.
    function getEntries(name) {
      const entries = new Map();
      for (const [path, entry] of Object.entries(storage.get(SENT_KEY) || {})) {
        entries.set(path, { entry: { ...entry, name } });
      }
      for (const { path, values, submit } of getResults()) {
        entries.set(path, { entry: { name, ...values }, submit });
      }
      return [...entries];
    }

    // Returns what is online now, or null if it isn't there.
    async function send(path, { entry, submit }) {
      let uid;
      if (submit) {
        const login = await getLogin();
        const values = await submit({ name: entry.name, token: login.token });
        // Refused: an older score may still be online.
        if (!values) return (storage.get(SENT_KEY) || {})[path] || null;
        entry = { name: entry.name, ...values };
        uid = login.uid;
      } else if (CHECKED.includes(path)) uid = await renameResult(path, entry);
      else uid = await saveResult(path, entry);
      if (!uid) return null;
      storage.set(UID_KEY, uid);
      return entry;
    }

    // Sends each best result that changed (or whose nickname changed) since last time.
    function sync() {
      return enqueue(async () => {
        const name = getName();
        if (!name) return;
        await checkRemoved();
        const key = nameKey(name);
        const isSent = ([path, { entry, submit }]) =>
          !submit && JSON.stringify((storage.get(SENT_KEY) || {})[path]) === JSON.stringify(entry);
        const unsent = getEntries(name).filter((item) => !isSent(item));
        const owned = storage.get(OWNED_KEY) || [];
        if (!unsent.length && owned.length === 1 && owned[0] === key) return;

        try {
          await reserve(name, false);
        } catch (error) {
          nameTaken = error instanceof NameTakenError;
          throw error;
        }
        nameTaken = false;

        let failure = null;
        for (const [path, item] of unsent) {
          try {
            const saved = await send(path, item);
            const { [path]: old, ...others } = storage.get(SENT_KEY) || {};
            storage.set(SENT_KEY, saved ? { ...others, [path]: saved } : others);
          } catch (error) {
            failure = error; // still try the other results
          }
        }
        if (failure) throw failure;

        // Old nicknames are given up only once no list shows them any more.
        for (const old of storage.get(OWNED_KEY) || []) {
          if (old !== key) await releaseName(old);
        }
        storage.set(OWNED_KEY, [key]);
      });
    }

    // For automatic saves: if offline, it's sent on the next visit or reconnect.
    function syncQuietly() {
      sync().catch((error) => console.warn('Score not saved online yet:', error));
    }

    function showForm(show) {
      form.hidden = !show;
      playerEl.hidden = show;
      playerNameEl.textContent = getName();
      input.value = getName();
      errorEl.textContent = '';
    }

    function showTaken(name) {
      errorEl.textContent = `Someone already uses "${name}". Please pick another nickname.`;
    }

    function drawList(entries) {
      listEl.replaceChildren(
        ...entries.map(({ name, values, mine }) => {
          const row = document.createElement('li');
          row.classList.toggle('mine', mine);
          const nameEl = document.createElement('span');
          nameEl.textContent = mine ? `${name} (you)` : name; // textContent keeps names safe
          const resultEl = document.createElement('strong');
          resultEl.textContent = formatResult(values);
          row.append(nameEl, resultEl);
          return row;
        })
      );
    }

    function describe(entries, path, saveFailed) {
      if (saveFailed) return "Your score couldn't be saved. It will be tried again later.";
      if (!entries.length) return 'No scores yet. Be the first!';
      const rank = entries.findIndex((entry) => entry.mine) + 1;
      if (rank) return `You're number ${rank}!`;
      const own = getResults().find((result) => result.path === path);
      if (getName() && own) {
        return `Your best is ${formatResult(own.values)}. Beat ${formatResult(entries.at(-1).values)} to reach the top ${TOP}.`;
      }
      return '';
    }

    async function refresh() {
      const id = ++latestRefresh;
      const board = getBoard();
      listEl.replaceChildren();
      statusEl.textContent = 'Loading...';
      let saveFailed = false;
      try {
        await sync();
      } catch (error) {
        saveFailed = true;
        if (id === latestRefresh && error instanceof NameTakenError) {
          showForm(true);
          showTaken(getName());
        }
        console.warn('Score not saved online yet:', error);
      }
      try {
        const entries = await fetchTop(board);
        if (id !== latestRefresh) return;
        drawList(entries);
        statusEl.textContent = describe(entries, board.path, saveFailed);
      } catch (error) {
        if (id !== latestRefresh) return;
        console.warn('Leaderboard not loaded:', error);
        listEl.replaceChildren();
        statusEl.textContent = "The leaderboard couldn't be loaded. Check your connection and try again.";
      }
    }

    function open() {
      showForm(!getName());
      if (!dialog.open) dialog.showModal();
      refresh();
    }

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (saveBtn.disabled) return;
      const name = input.value.normalize('NFC').trim().replace(/\s+/g, ' ');
      if (!NAME_PATTERN.test(name)) {
        errorEl.textContent = 'Use letters and numbers. Spaces and _ . - are fine too, but not at the start.';
        input.focus();
        return;
      }
      errorEl.textContent = '';
      saveBtn.disabled = true;
      try {
        await enqueue(() => reserve(name, name !== getName()));
        storage.set(NAME_KEY, name);
        nameTaken = false;
        showForm(false);
        refresh();
      } catch (error) {
        if (error instanceof NameTakenError) {
          showTaken(name);
        } else {
          console.warn('Nickname not saved:', error);
          errorEl.textContent = "Your nickname couldn't be saved. Check your connection and try again.";
        }
        input.focus();
      } finally {
        saveBtn.disabled = false;
      }
    });

    document.getElementById('change-name').addEventListener('click', () => {
      showForm(true);
      input.focus();
    });
    document.getElementById('open-leaderboard').addEventListener('click', open);

    // Closing without a nickname means "don't ask me after every game".
    dialog.addEventListener('close', () => {
      if (!getName()) storage.set(SKIP_KEY, true);
    });

    window.addEventListener('online', syncQuietly);
    syncQuietly();

    return {
      open,
      refresh,
      sync: syncQuietly,
      gameOver() {
        if (nameTaken) {
          nameTaken = false; // ask once, not after every game
          open();
        } else if (!getName() && getResults().length && !storage.get(SKIP_KEY)) open();
        else syncQuietly();
      },
    };
  }

  window.Leaderboard = { create };
})();
