import { AdapterError } from '../adapter/adapter.js';
import { compileSong } from '../compile/compile.js';

function entryFor(show, index, compile, slotBanks, bind) {
  const song = show.songs[index];
  if (!song) return null;
  const compiled = compile(song);
  const bank = slotBanks?.bySong?.[song.id];
  const bindings = bank && bind ? bind(compiled, bank) : undefined;
  return {
    index,
    songId: song.id,
    compiled,
    ...(bank ? { bank } : {}),
    ...(bindings ? { bindings } : {}),
    bindingStatus: bindings ? 'ready' : 'unresolved',
  };
}

export class NextSongCache {
  constructor({ show, compile = compileSong, slotBanks, bind, startIndex = 0 }) {
    if (!show || !Array.isArray(show.songs) || show.songs.length === 0) {
      throw new AdapterError('show.empty', 'show must contain at least one song');
    }
    if (!Number.isInteger(startIndex) || startIndex < 0 || startIndex >= show.songs.length) {
      throw new AdapterError('show.start_index', 'start Song index is outside the Show', {
        startIndex,
        songCount: show.songs.length,
      });
    }
    this.show = show;
    this.compile = compile;
    this.slotBanks = slotBanks;
    this.bind = bind;
    this.current = entryFor(show, startIndex, compile, slotBanks, bind);
    this.next = entryFor(show, startIndex + 1, compile, slotBanks, bind);
  }

  markBindings(which, status) {
    if (!['current', 'next'].includes(which) || !this[which]) {
      throw new AdapterError('show.cache_slot', `cache slot is unavailable: ${which}`, { which });
    }
    if (typeof status !== 'string' || status.length === 0) {
      throw new AdapterError('show.binding_status', 'binding status must be non-empty');
    }
    this[which].bindingStatus = status;
    return this[which].bindingStatus;
  }

  advance() {
    if (!this.next) return null;
    this.current = this.next;
    this.next = entryFor(
      this.show,
      this.current.index + 1,
      this.compile,
      this.slotBanks,
      this.bind,
    );
    return this.current;
  }

  snapshot() {
    const copy = (entry) => entry && ({
      index: entry.index,
      songId: entry.songId,
      bindingStatus: entry.bindingStatus,
      compiled: entry.compiled,
      ...(entry.bank ? { bank: entry.bank } : {}),
      ...(entry.bindings ? { bindings: entry.bindings } : {}),
    });
    return { current: copy(this.current), next: copy(this.next) };
  }
}
