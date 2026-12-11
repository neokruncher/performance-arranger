// Series TV (maintainer, 2026-09-19): transposed loop variants, built once after
// the take. The compiler declared one slot per distinct shift on the loop's
// own lane (bindings.loops[source][loop].variants); this builder fills them
// right after the capture window ends, from the base clip's notes through
// the pure `transposeNotes`, in one composite adapter call. Nothing here is
// on the clock: a transposed PLAY is an ordinary slot launch, and a variant
// that is not ready when its PLAY is due is the scheduler's hold-and-rejoin
// (core/sched/scheduler.js). Decision 8: the build runs on the lane's
// read-back that the base clip has stopped recording; decision 6: a
// re-record rebuilds.
import { AdapterError } from '../adapter/adapter.js';
import { transposeNotes } from '../model/transpose.js';

// The scheduler's own bound for a slot that never settles (attempts > 400).
const BASE_READY_ATTEMPT_LIMIT = 400;

function slotKey(track, slot) {
  return `${track}#${slot}`;
}

function loopKey(source, loop) {
  return `${source}/${loop}`;
}

export class VariantBuilder {
  constructor({ adapter, bindings, hud, now = () => Date.now() }) {
    this.adapter = adapter;
    this.bindings = bindings;
    this.hud = hud;
    this.now = now;
    this.pending = [];
    this.ready = new Map();
    this.building = new Set();
    this.cancelled = false;
    this.work = new Set();
    // The engine tracks a build like a tick of its own (state-machine.js
    // trackTransportTick); without one the work is simply the promise.
    this.track = (work) => work;
  }

  variantsOf(source, loop) {
    return this.bindings.loops?.[source]?.[loop]?.variants ?? {};
  }

  hasVariants(source, loop) {
    return Object.keys(this.variantsOf(source, loop)).length > 0;
  }

  /** A loop's variants are stale: forget them and build again after the take. */
  register(source, loop, { adopt = false } = {}) {
    if (!this.hasVariants(source, loop)) return false;
    const assignment = this.bindings.loops[source][loop];
    for (const variant of Object.values(this.variantsOf(source, loop))) {
      this.ready.delete(slotKey(assignment.track, variant.slot));
    }
    const key = loopKey(source, loop);
    if (this.pending.some((entry) => entry.key === key)) return true;
    this.pending.push({ key, source, loop, attempts: 0, adopt });
    return true;
  }

  isReady(track, slot) {
    return this.ready.has(slotKey(track, slot));
  }

  readyInfo(track, slot) {
    return this.ready.get(slotKey(track, slot)) ?? null;
  }

  cancel() {
    this.cancelled = true;
    this.pending = [];
  }

  /** Start any build whose base clip has settled; never blocks the tick. */
  update(transport) {
    if (this.cancelled) return;
    for (const entry of [...this.pending]) {
      if (this.building.has(entry.key)) continue;
      this.building.add(entry.key);
      const work = this.track(this.settleAndBuild(entry, transport).finally(() => {
        this.building.delete(entry.key);
      }));
      this.work.add(work);
      void Promise.resolve(work).finally(() => this.work.delete(work));
    }
  }

  async drain() {
    while (this.work.size > 0) await Promise.allSettled([...this.work]);
  }

  async settleAndBuild(entry, transport) {
    const assignment = this.bindings.loops[entry.source][entry.loop];
    let base;
    try {
      base = await this.adapter.getSlot(assignment.track, assignment.slot);
    } catch (error) {
      this.fail(entry, error, transport);
      return;
    }
    if (this.cancelled || !this.pending.includes(entry)) return;
    if (base.isRecording || base.isTriggered) {
      entry.attempts += 1;
      if (entry.attempts > BASE_READY_ATTEMPT_LIMIT) {
        this.fail(entry, new AdapterError('variant.base_not_ready', 'the take never read back as finished', {
          track: assignment.track, slot: assignment.slot, attempts: entry.attempts,
        }), transport);
      }
      return;
    }
    if (!base.hasClip) {
      // A take Live did not keep is the existing missing-loop case at its
      // PLAY; there is nothing to build from.
      this.fail(entry, new AdapterError('variant.base_missing', 'the take left no clip to transpose', {
        track: assignment.track, slot: assignment.slot,
      }), transport);
      return;
    }
    this.pending = this.pending.filter((candidate) => candidate !== entry);
    if (entry.adopt && await this.adoptExisting(entry, assignment)) return;
    await this.build(entry, assignment, transport);
  }

  // A rerun with kept takes: the variants built last time are still in
  // their slots (Reset deletes them with the take), so they are adopted
  // rather than rebuilt when every one reads back as a clip.
  async adoptExisting(entry, assignment) {
    const variants = Object.values(this.variantsOf(entry.source, entry.loop));
    const slots = await this.adapter.getSlots(variants.map(({ slot }) => ({ track: assignment.track, slot })));
    if (this.cancelled) return true;
    if (!slots.every((slot) => slot?.hasClip && slot.lengthBeats > 0)) return false;
    variants.forEach((variant, index) => {
      this.ready.set(slotKey(assignment.track, variant.slot), { lengthBeats: slots[index].lengthBeats, adopted: true });
    });
    return true;
  }

  async build(entry, assignment, transport) {
    const startedAt = this.now();
    const { track, slot } = assignment;
    const variants = Object.entries(this.variantsOf(entry.source, entry.loop));
    try {
      if (typeof this.adapter.getClipNotesAll !== 'function' || typeof this.adapter.buildTransposedClips !== 'function') {
        throw new AdapterError('variant.unsupported', 'the adapter cannot read or build MIDI clips');
      }
      const base = await this.adapter.getClipNotesAll(track, slot);
      if (this.cancelled) return;
      if (!base.hasClip) throw new AdapterError('variant.base_missing', 'the take left no clip to transpose', { track, slot });
      // Decision 6: a rebuild clears the old variants first; the composite
      // build refuses an occupied target.
      const occupied = await this.adapter.getSlots(variants.map(([, variant]) => ({ track, slot: variant.slot })));
      for (const [index, [, variant]] of variants.entries()) {
        if (occupied[index]?.hasClip) await this.adapter.deleteClip(track, variant.slot);
      }
      const requests = variants.map(([key, variant]) => {
        const shifted = transposeNotes(base.notes, variant.transpose, variant.key);
        return { key, slot: variant.slot, name: variant.name, notes: shifted.notes, dropped: shifted.dropped };
      });
      const results = await this.adapter.buildTransposedClips(track, slot, requests.map(({ key, ...request }) => request));
      if (this.cancelled) return;
      for (const request of requests) {
        const result = Array.isArray(results) ? results.find((candidate) => candidate.slot === request.slot) : undefined;
        if (!result?.hasClip || result.noteCount !== request.notes.length) {
          throw new AdapterError('variant.readback', 'a variant did not read back as built', {
            track, slot: request.slot, expected: request.notes.length, actual: result?.noteCount ?? null,
          });
        }
        this.ready.set(slotKey(track, request.slot), { lengthBeats: result.lengthBeats ?? base.lengthBeats });
      }
      this.hud.emit('variantsBuilt', {
        source: entry.source,
        loop: entry.loop,
        track,
        variants: requests.map(({ key, name, slot: variantSlot, notes, dropped }) => ({
          variantKey: key, name, slot: variantSlot, noteCount: notes.length, dropped,
        })),
        baseNotes: base.count,
        ms: this.now() - startedAt,
      }, transport.beats);
    } catch (error) {
      this.fail(entry, error, transport, this.now() - startedAt);
    }
  }

  fail(entry, error, transport, ms = 0) {
    this.pending = this.pending.filter((candidate) => candidate !== entry);
    this.hud.emit('variantsFailed', {
      source: entry.source,
      loop: entry.loop,
      code: error?.code ?? 'variant.failed',
      message: error?.message ?? String(error),
      ms,
    }, transport.beats);
  }
}
