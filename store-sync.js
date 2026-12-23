'use strict';
// ✿ the shared board ✿
// Wraps whichever store this device has (computer, phone, browser) so that, once you two are
// paired, every change also goes up to the shared board and your partner's changes come down.
// Offline first: everything is saved on this device before anything else happens, and syncing
// simply catches up whenever there's internet.
(function syncStore() {
  const cfg = window.SYNC_CONFIG;
  const local = window.desktopStore || window.baseStore; // computer, else phone/browser
  window.store = local; // works without the shared board too (no internet library, no config)
  if (!local || !cfg?.url || !window.supabase?.createClient) return;

  const db = window.supabase.createClient(cfg.url, cfg.key, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: 'our-little-dates-auth' },
  });
  const META_KEYS = ['names', 'settings', 'mochi'];
  const PHOTO_NAME = /^[a-z0-9-]+\.jpg$/;
  const PAGE = 500;

  // ---------- what we remember about syncing (kept inside the dates file as `_sync`) ----------
  const blankMeta = () => ({
    boardId: null, code: null,
    me: 'a',            // which of the two names is the person holding THIS device (never synced)
    cursor: null,       // server time of the newest change we've pulled
    known: {},          // id -> fingerprint of that idea as last saved/synced (spots edits)
    dirty: {},          // id -> true: changed here, not on the board yet
    base: {},           // id -> fingerprint both sides last agreed on, while it's dirty (for merging)
    tombstones: {},     // id -> { id, deleted, updatedAt }: deleted here, not on the board yet
    metaKnown: '', metaAt: 0, metaDirty: false,
    uploaded: [],       // photo names already on the board
  });
  let meta = blankMeta();
  let current = null;   // the newest data (what the app last saved, or what we last handed it)
  let onRemote = null;  // app's "here's fresh data from your partner" callback
  let status = 'off';   // off | syncing | synced | offline | error
  let statusDetail = '';
  const statusFns = new Set();
  const localPhotos = new Set();

  // Postgres stores json with its keys in its own order, so compare with sorted keys instead.
  const stable = (v) => (Array.isArray(v) ? `[${v.map(stable).join(',')}]`
    : v && typeof v === 'object' ? `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`
      : JSON.stringify(v));
  const fingerprint = (idea) => stable({ ...idea, updatedAt: undefined });
  const metaOf = (d) => Object.fromEntries(META_KEYS.map((k) => [k, d?.[k]]));
  const paired = () => Boolean(meta.boardId);

  function setStatus(s, detail = '') {
    if (s === status && detail === statusDetail) return;
    status = s; statusDetail = detail;
    statusFns.forEach((fn) => { try { fn(s, detail); } catch { /* a bad listener shouldn't stop syncing */ } });
  }

  // ---------- ✿ when you both changed the same date ✿ ----------
  // `mine` is this device's version, `theirs` came from the board, `base` is what it looked like
  // when both last agreed (null if unknown). Either one may be a deleted marker:
  // { id, deleted: true, updatedAt }. Goes field by field: what only one of you changed is kept,
  // and where you both changed it, words are kept from both and the newest edit decides the rest.
  function mergeIdea(mine, theirs, base) {
    const newest = (theirs.updatedAt || 0) > (mine.updatedAt || 0) ? theirs : mine;
    if (mine.deleted || theirs.deleted) {
      if (mine.deleted && theirs.deleted) return theirs;
      const alive = mine.deleted ? theirs : mine;
      if (!base) return newest;
      // an edit beats a delete: a memory someone just wrote shouldn't vanish
      return fingerprint(alive) === stable(base) ? (mine.deleted ? mine : theirs) : alive;
    }
    if (!base) return newest;
    const same = (a, b) => stable(a) === stable(b);
    const out = {};
    for (const k of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
      const [m, t, b] = [mine[k], theirs[k], base[k]];
      if (same(m, t) || same(m, b)) out[k] = t;
      else if (same(t, b)) out[k] = m;
      else if (k === 'note' || k === 'memory') out[k] = bothTexts(t || '', m || '');
      else if (Array.isArray(m) && Array.isArray(t)) { // tags, stickers, photos: everyone's additions, minus what I took off
        const was = Array.isArray(b) ? b : [];
        out[k] = [...new Set([...t.filter((x) => m.includes(x) || !was.includes(x)), ...m.filter((x) => !was.includes(x))])];
      } else out[k] = newest[k];
    }
    out.updatedAt = Math.max(Date.now(), mine.updatedAt || 0, theirs.updatedAt || 0);
    return out;
  }
  const bothTexts = (a, b) => (a.includes(b) ? a : b.includes(a) ? b : `${a}\n${b}`);

  // this date matches the board again
  function settle(id) { delete meta.dirty[id]; delete meta.tombstones[id]; delete meta.base[id]; }
  function markDirty(id) {
    if (!meta.dirty[id] && meta.known[id]) meta.base[id] = meta.known[id];
    meta.dirty[id] = true;
  }

  // ---------- noticing changes made on this device ----------
  function noteLocalChanges(data) {
    if (!data?.ideas) return;
    const now = Date.now();
    const seen = new Set();
    for (const idea of data.ideas) {
      seen.add(idea.id);
      const fp = fingerprint(idea);
      if (meta.known[idea.id] !== fp) {
        idea.updatedAt = now; // stamped onto the idea itself, so it travels with it
        markDirty(idea.id);
        meta.known[idea.id] = fp;
        delete meta.tombstones[idea.id];
      }
    }
    for (const id of Object.keys(meta.known)) {
      if (seen.has(id)) continue;
      markDirty(id);
      delete meta.known[id];
      meta.tombstones[id] = { id, deleted: true, updatedAt: now };
    }
    const m = stable(metaOf(data));
    if (m !== meta.metaKnown) { meta.metaKnown = m; meta.metaAt = now; meta.metaDirty = true; }
  }

  const saveLocal = () => local.save({ ...current, _sync: meta });

  // ---------- signing in (anonymous: no passwords, just "this device") ----------
  async function ensureSession() {
    const { data } = await db.auth.getSession();
    if (data.session) return { fresh: false };
    const { error } = await db.auth.signInAnonymously();
    if (error) throw error;
    return { fresh: true };
  }

  // A brand-new sign-in (app data cleared, reinstall…) isn't on the board yet: rejoin with our code.
  // Says false when there's no way back: the board was deleted, or this device was taken off it.
  async function ensureMember() {
    const { fresh } = await ensureSession();
    if (!fresh) {
      const { data, error } = await db.from('boards').select('id').eq('id', meta.boardId).maybeSingle();
      if (error) throw error;
      if (data) return true;
    }
    const { error } = await db.rpc('join_board', { code: meta.code });
    if (error && /no board with that code/i.test(error.message)) return false;
    if (error) throw error;
    return true;
  }

  // Stop sharing here. Every date and photo on this device stays.
  async function forget(why = '') {
    stopListening();
    meta = { ...blankMeta(), me: meta.me }; // still the same person, just not sharing
    await saveLocal();
    setStatus('off', why);
  }

  // The photos of a closing board, then the board. Any device on it can finish the job,
  // so it still gets done if the one that asked went offline halfway.
  async function finishDeleting(boardId) {
    for (;;) {
      const { data: files, error } = await db.storage.from('photos').list(boardId, { limit: 100 });
      if (error) throw error;
      if (!files.length) break;
      const { data: gone, error: e2 } = await db.storage.from('photos').remove(files.map((f) => `${boardId}/${f.name}`));
      if (e2) throw e2;
      if (!gone?.length) throw new Error("couldn't remove the photos");
    }
    const { error } = await db.rpc('delete_board', { board: boardId });
    if (error && !/not on that board/i.test(error.message)) throw error; // the other device got there first
    await db.auth.signOut({ scope: 'local' }).catch(() => {}); // its anonymous id is gone too
  }

  // ---------- one round of syncing: fetch → merge → push → photos ----------
  // Fetching is slow and the app may save meanwhile, so nothing is touched while we wait…
  async function fetchRemote() {
    const rows = [];
    let cursor = meta.cursor;
    // look back a few seconds further than needed: two saves at once can land out of order
    const since = cursor && new Date(Date.parse(cursor) - 10_000).toISOString();
    for (;;) {
      let q = db.from('ideas').select('id, data, deleted, synced_at').eq('board_id', meta.boardId)
        .order('synced_at', { ascending: true }).order('id', { ascending: true }).range(rows.length, rows.length + PAGE - 1);
      if (since) q = q.gt('synced_at', since);
      const { data: page, error } = await q;
      if (error) throw error;
      rows.push(...page);
      if (page.length) cursor = page[page.length - 1].synced_at;
      if (page.length < PAGE) break;
    }
    const { data: board, error } = await db.from('boards').select('invite_code, closing_at, meta, meta_updated_at').eq('id', meta.boardId).maybeSingle();
    if (error) throw error;
    return { rows, cursor, board };
  }

  // …then everything is applied AND handed to the app in one go, with no waiting in between,
  // so a save can never sneak in with an older copy (and make your partner's new date look deleted).
  function applyRemoteAll({ rows, cursor, board }) {
    let changed = false;
    for (const row of rows) changed = applyRemote(row) || changed;
    meta.cursor = cursor;
    if (board) meta.code = board.invite_code; // it changes when a device is taken off the board
    if (board && Number(board.meta_updated_at) > meta.metaAt) {
      const theirs = board.meta || {};
      const pets = Math.max(Number(current.mochi?.pets) || 0, Number(theirs.mochi?.pets) || 0); // pets only ever add up
      for (const k of META_KEYS) if (theirs[k] !== undefined) current[k] = theirs[k];
      current.mochi = { ...(current.mochi || {}), pets };
      meta.metaAt = Number(board.meta_updated_at);
      meta.metaKnown = stable(metaOf(current));
      meta.metaDirty = pets !== (Number(theirs.mochi?.pets) || 0);
      changed = true;
    }
    if (changed && onRemote) {
      current = structuredClone(current);
      onRemote(structuredClone(current));
    }
    return changed;
  }

  function applyRemote(row) {
    const id = row.id;
    const theirs = row.deleted ? { id, deleted: true, updatedAt: Number(row.data?.updatedAt) || 0 } : { ...row.data, id };
    const idx = current.ideas.findIndex((i) => i.id === id);
    const mine = idx >= 0 ? current.ideas[idx] : meta.tombstones[id] || null;

    let keep = theirs;
    if (mine && meta.dirty[id]) {
      if (fingerprint(mine) !== fingerprint(theirs)) keep = mergeIdea(mine, theirs, meta.base[id] ? JSON.parse(meta.base[id]) : null);
      if (fingerprint(keep) === fingerprint(theirs)) keep = theirs;
    }
    if (keep === theirs) settle(id);
    else {
      meta.dirty[id] = true;
      if (theirs.deleted) delete meta.base[id]; else meta.base[id] = fingerprint(theirs); // that's merged in now
      if (!keep.deleted) delete meta.tombstones[id];
    }

    if (keep.deleted) {
      if (idx < 0) return false;
      current.ideas.splice(idx, 1);
      delete meta.known[id];
      if (keep !== theirs) meta.tombstones[id] = keep;
      return true;
    }
    const before = idx >= 0 ? fingerprint(current.ideas[idx]) : null;
    if (idx >= 0) current.ideas[idx] = keep; else current.ideas.push(keep);
    meta.known[id] = fingerprint(keep);
    return before !== meta.known[id];
  }

  async function push() {
    const ids = Object.keys(meta.dirty);
    if (ids.length) {
      const sent = {}; // id -> what we sent, so an edit made *while* sending isn't marked as done
      const rows = ids.map((id) => {
        const tomb = meta.tombstones[id];
        if (tomb) { sent[id] = 'deleted'; return { board_id: meta.boardId, id, deleted: true, data: { updatedAt: tomb.updatedAt } }; }
        const idea = current.ideas.find((i) => i.id === id);
        if (!idea) { delete meta.dirty[id]; return null; }
        sent[id] = fingerprint(idea);
        return { board_id: meta.boardId, id, deleted: false, data: structuredClone(idea) };
      }).filter(Boolean);
      for (let i = 0; i < rows.length; i += PAGE) {
        const { error } = await db.from('ideas').upsert(rows.slice(i, i + PAGE), { onConflict: 'board_id,id' });
        if (error) throw error;
      }
      for (const id of Object.keys(sent)) {
        const now = meta.tombstones[id] ? 'deleted' : meta.known[id];
        if (now === sent[id]) settle(id);
        else if (sent[id] === 'deleted') delete meta.base[id];
        else meta.base[id] = sent[id]; // edited again meanwhile: the board has what we just sent
      }
    }
    if (meta.metaDirty) {
      const { error } = await db.from('boards').update({ meta: metaOf(current), meta_updated_at: meta.metaAt }).eq('id', meta.boardId);
      if (error) throw error;
      meta.metaDirty = false;
    }
  }

  // Photos: send ours that the board doesn't have, fetch theirs that this device doesn't have.
  async function syncPhotos() {
    const wanted = [...new Set(current.ideas.flatMap((i) => i.photos || []))].filter((n) => PHOTO_NAME.test(n));
    const uploaded = new Set(meta.uploaded);
    let gotNew = false;
    for (const name of wanted) {
      const path = `${meta.boardId}/${name}`;
      const here = localPhotos.has(name) || (await local.hasPhoto(name));
      if (here) localPhotos.add(name);
      if (here && !uploaded.has(name)) {
        const bytes = await local.readPhoto(name);
        if (!bytes) continue;
        const { error } = await db.storage.from('photos').upload(path, bytes, { contentType: 'image/jpeg', upsert: false });
        if (error && /row-level security/i.test(error.message)) throw new Error('the shared board has no room for more photos');
        if (error && !/exist|duplicate/i.test(error.message)) throw error; // "already there" is fine
        uploaded.add(name);
      } else if (!here) {
        const { data: blob, error } = await db.storage.from('photos').download(path);
        if (error) continue; // not uploaded yet by the other phone — next round
        await local.writePhoto(name, new Uint8Array(await blob.arrayBuffer()));
        localPhotos.add(name);
        uploaded.add(name);
        gotNew = true;
      }
    }
    meta.uploaded = [...uploaded];
    return gotNew;
  }

  const ENDED = 'this device is no longer on the shared board. everything on it is still saved here ♡';
  let running = false;
  let again = false;
  async function syncNow() {
    if (!paired() || !current) return;
    if (running) { again = true; return; }
    running = true;
    setStatus('syncing');
    try {
      do {
        again = false;
        if (!navigator.onLine) { setStatus('offline'); return; }
        if (!(await ensureMember())) { await forget(ENDED); return; }
        listen();
        const remote = await fetchRemote();
        if (remote.board?.closing_at) { await finishDeleting(meta.boardId); await forget(ENDED); return; }
        applyRemoteAll(remote);
        await push();
        const newPhotos = await syncPhotos();
        await saveLocal();
        if (newPhotos && onRemote) onRemote(structuredClone(current)); // re-draw with the arrived photos
      } while (again);
      setStatus('synced');
    } catch (err) {
      console.warn('[sync]', err);
      setStatus(navigator.onLine ? 'error' : 'offline', err?.message || String(err));
    } finally {
      running = false;
    }
  }

  let syncTimer;
  const syncSoon = (ms = 1200) => { clearTimeout(syncTimer); syncTimer = setTimeout(syncNow, ms); };

  // ---------- live updates from your partner ----------
  let channel = null;
  function listen() {
    if (channel || !paired()) return;
    channel = db.channel(`board-${meta.boardId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'ideas', filter: `board_id=eq.${meta.boardId}` }, () => syncSoon(300))
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'boards', filter: `id=eq.${meta.boardId}` }, () => syncSoon(300))
      .subscribe();
  }
  function stopListening() { if (channel) { db.removeChannel(channel); channel = null; } }

  window.addEventListener('online', () => syncSoon(200));
  window.addEventListener('offline', () => paired() && setStatus('offline'));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncSoon(200); });
  setInterval(() => { if (!document.hidden) syncNow(); }, 60_000); // a gentle safety net

  // ---------- the store the app sees: the same one, plus sharing ----------
  window.store = {
    ...local,

    async load() {
      const raw = await local.load();
      if (raw && typeof raw === 'object') {
        if (raw._sync) meta = { ...blankMeta(), ...raw._sync };
        delete raw._sync;
      }
      current = raw;
      if (paired()) { listen(); syncSoon(800); } // first sync after the board is on screen
      return raw;
    },

    async save(data) {
      current = data;
      if (paired()) noteLocalChanges(data);
      const ok = await saveLocal();
      if (paired()) syncSoon();
      return ok;
    },

    async addPhoto(bytes) {
      const name = await local.addPhoto(bytes);
      localPhotos.add(name);
      return name;
    },

    // The app hands us a function to call when your partner's changes arrive.
    subscribe(fn) { onRemote = fn; },

    sharing: {
      get paired() { return paired(); },
      get code() { return meta.code; },
      get me() { return meta.me; },
      get status() { return status; },
      get statusDetail() { return statusDetail; },
      onStatus(fn) { statusFns.add(fn); return () => statusFns.delete(fn); },
      syncNow,

      // Start a shared board from everything on this device.
      async create() {
        await ensureSession();
        const { data, error } = await db.rpc('create_board', { board_meta: metaOf(current) });
        if (error) throw error;
        meta = { ...blankMeta(), boardId: data[0].board_id, code: data[0].invite_code, me: 'a' };
        noteLocalChanges(current); // every idea + the names count as new for the board
        await saveLocal();
        listen();
        await syncNow();
        return meta.code;
      },

      // Join your partner's board. The little example dates on a fresh install are left behind;
      // anything you wrote yourself on this device gets added to the shared board.
      async join(code) {
        await ensureSession();
        const { data: boardId, error } = await db.rpc('join_board', { code });
        if (error) throw error;
        const { data: board, error: e2 } = await db.from('boards').select('invite_code, meta, meta_updated_at').eq('id', boardId).single();
        if (e2) throw e2;
        // On this device "a" meant you; on the shared board you're "b", so your own ideas swap over.
        const swap = { a: 'b', b: 'a' };
        current.ideas = current.ideas.filter((i) => !i.example).map((i) => ({ ...i, who: swap[i.who] || i.who }));
        meta = { ...blankMeta(), boardId, code: board.invite_code, me: 'b' };
        noteLocalChanges(current);
        meta.metaDirty = false; // their names/settings win on joining
        meta.metaAt = 0;
        await saveLocal();
        listen();
        await syncNow();
        if (onRemote) onRemote(structuredClone(current));
        return meta.code;
      },

      // This device stops sharing; its copy of everything stays right here.
      async leave() {
        try {
          const { data } = await db.auth.getUser();
          if (data?.user) await db.from('board_members').delete().eq('board_id', meta.boardId).eq('user_id', data.user.id);
        } catch { /* offline: the board just keeps a stale member, harmless */ }
        await forget();
      },

      // Every device on the board: [{ id, joinedAt, here }], oldest first.
      async devices() {
        const { data: s } = await db.auth.getSession();
        const { data, error } = await db.from('board_members').select('user_id, joined_at')
          .eq('board_id', meta.boardId).order('joined_at', { ascending: true });
        if (error) throw error;
        return data.map((d) => ({ id: d.user_id, joinedAt: d.joined_at, here: d.user_id === s.session?.user.id }));
      },

      // Takes another device off the board; the invite code changes so it can't come back.
      async removeDevice(id) {
        const { data: code, error } = await db.rpc('remove_device', { board: meta.boardId, device: id });
        if (error) throw error;
        meta.code = code;
        await saveLocal();
        return code;
      },

      // Deletes the online board for everyone on it. Each device keeps its own copy.
      async deleteBoard() {
        while (running) await new Promise((r) => setTimeout(r, 100)); // let a sync finish first
        running = true;
        try {
          const { error } = await db.rpc('close_board', { board: meta.boardId });
          if (error) throw error;
          await finishDeleting(meta.boardId);
          await forget();
        } finally { running = false; }
      },
    },
  };
})();
