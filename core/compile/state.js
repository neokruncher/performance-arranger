function cloneState(state) {
  return {
    sources: Object.fromEntries(Object.entries(state.sources).map(([alias, source]) => [
      alias,
      { monitor: source.monitor, playing: [...source.playing] },
    ])),
    assets: Object.fromEntries(Object.entries(state.assets ?? {}).map(([alias, asset]) => [
      alias,
      { ...asset },
    ])),
    params: { ...state.params },
    devices: { ...state.devices },
  };
}

function setPlaying(state, source, loop, playing, { monophonic = false } = {}) {
  if (!state.sources[source]) return;
  if (playing && monophonic) {
    state.sources[source].playing = [loop];
    return;
  }
  const loops = new Set(state.sources[source].playing);
  if (playing) loops.add(loop);
  else loops.delete(loop);
  state.sources[source].playing = [...loops].sort();
}

export function createInitialState(song) {
  return {
    sources: Object.fromEntries(song.sources.map((source) => [
      source.alias,
      { monitor: false, playing: [] },
    ])),
    assets: Object.fromEntries(song.assets.map((asset) => [
      asset.alias,
      { laneId: asset.laneId, playing: false },
    ])),
    params: {},
    devices: {},
  };
}

/** Apply one compiled Part and return its desired state at the closing boundary. */
export function deriveExitState(entryState, events, { monophonic = false } = {}) {
  const state = cloneState(entryState);
  const effects = [];
  events.forEach((event, index) => {
    if (event.kind === 'rampParam') {
      effects.push({
        at: event.bar + event.durationBars,
        phase: 0,
        index,
        kind: 'rampComplete',
        event,
      });
    }
    effects.push({ at: event.bar, phase: 1, index, kind: event.kind, event });
  });
  effects.sort((left, right) => (
    left.at - right.at || left.phase - right.phase || left.index - right.index
  ));

  for (const effect of effects) {
    const event = effect.event;
    switch (effect.kind) {
      case 'playLoop':
      case 'overdubLoop':
        setPlaying(state, event.source, event.loop, true, { monophonic });
        break;
      case 'stopLoop':
        setPlaying(state, event.source, event.loop, false, { monophonic });
        break;
      case 'recordLoop':
        if (monophonic && state.sources[event.source]) state.sources[event.source].playing = [];
        break;
      case 'monitorOn':
        if (state.sources[event.source]) state.sources[event.source].monitor = true;
        break;
      case 'monitorOff':
        if (state.sources[event.source]) state.sources[event.source].monitor = false;
        break;
      case 'launchClip': {
        const selected = state.assets[event.asset];
        if (!selected) break;
        for (const asset of Object.values(state.assets)) {
          if (asset.laneId === selected.laneId) asset.playing = false;
        }
        selected.playing = true;
        break;
      }
      case 'stopAsset': {
        const selected = state.assets[event.asset];
        if (!selected) break;
        for (const asset of Object.values(state.assets)) {
          if (asset.laneId === selected.laneId) asset.playing = false;
        }
        break;
      }
      case 'setParam':
        state.params[event.target] = event.value;
        break;
      case 'rampComplete':
        state.params[event.target] = event.to;
        break;
      default:
        break;
    }
  }
  return cloneState(state);
}

export function copyState(state) {
  return cloneState(state);
}
