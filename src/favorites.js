// Favourite songs: kept on the headset (no account, nothing sent anywhere), shown as a folder
// at the top of Music. A song is saved with what the room needs to list and play it.
import { store } from './api.js';

const KEY = 'favs';
const MAX = 500;
const listeners = new Set();
let ids = null; // quick lookup for drawing long song lists

export const favorites = {
  /** Newest first. */
  list() { return store.get(KEY, []); },
  has(id) { if (!ids) ids = new Set(this.list().map((x) => x.id)); return !!id && ids.has(id); },
  /** Songs from your library only (not the demo, phone or one-off quick songs). */
  canSave(it) { return /^[0-9a-f]{16}$/.test(it?.id || '') && (it.kind || 'music') === 'music' && !it.local; },
  toggle(it) {
    if (!this.canSave(it)) return false;
    const rest = this.list().filter((x) => x.id !== it.id);
    const on = rest.length === this.list().length;
    const keep = { id: it.id, kind: 'music', title: it.title, artist: it.artist, album: it.album, cover: it.cover, duration: it.duration, ext: it.ext, karaoke: it.karaoke };
    store.set(KEY, on ? [keep, ...rest].slice(0, MAX) : rest);
    ids = null;
    for (const f of listeners) f();
    return on;
  },
  onChange(f) { listeners.add(f); },
};
