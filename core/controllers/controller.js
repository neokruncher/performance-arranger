import { serializeError } from '../adapter/adapter.js';

const VERB_METHODS = Object.freeze({
  start: 'start',
  toggle: 'toggle',
  reset: 'reset',
  previous: 'previousSong',
  next: 'nextSong',
  // V2/V7: Restart Song reaches the engine by the same path as every other
  // controller verb, so the HUD, the Push banks and any future surface cannot
  // drift apart. `cancel` and `rerecord` stay in this table deliberately: V2
  // and V7 removed their *controls*, and the ruling of 2026-09-06 was that the
  // engine paths remain reachable.
  restartsong: 'restartSong',
  hold: 'hold',
  continue: 'continue',
  skip: 'skip',
  cancel: 'cancelRecording',
  rerecord: 'reRecordLast',
  panic: 'panic',
  asset: 'triggerAsset',
  param: 'manualParamChange',
  // PF4: the Ready-only sound check, on or off. Reaches the runtime by the
  // same seam as every other verb so the HUD and Push cannot drift. S2e keeps
  // it for Push's button (its id and name are frozen in the patcher until
  // S2g); the runtime maps it onto a monitor selection.
  soundcheck: 'soundCheck',
  // S2e: the monitor rail's selection — one MIDI Source id or null, any
  // audio Source ids. The HUD sends it; S2g's Push encoder will too.
  monitor: 'monitor',
  // Maintainer, 2026-09-25/30: a HUD lane's mute — one Song Source alias and the
  // state it should hold. The Show writes its loop lanes and reads them back.
  laneMute: 'laneMute',
});

const FALSE_REASONS = Object.freeze({
  cancel: 'There is no active recording to cancel',
});

export const CONTROLLER_VERBS = Object.freeze(Object.keys(VERB_METHODS));

function declined(verb, reason, code = 'controller.declined', error) {
  return Object.freeze({
    performed: false,
    verb,
    code,
    declineReason: String(reason || 'Control was refused'),
    ...(error ? { error } : {}),
  });
}

function performed(verb, result) {
  return Object.freeze({ performed: true, verb, result });
}

function argumentsFor(command) {
  if (command.verb === 'asset') return [command.alias];
  if (command.verb === 'param') return [command.alias, command.value];
  if (command.verb === 'soundcheck') return [command.enabled];
  if (command.verb === 'monitor') return [monitorSelection(command)];
  if (command.verb === 'laneMute') return [command.source, command.muted];
  return [];
}

// S2e: a missing column is that column's empty selection, never a refusal.
function monitorSelection(command) {
  return { midi: command.midi ?? null, audio: Array.isArray(command.audio) ? [...command.audio] : command.audio ?? [] };
}

function validMonitorSelection({ midi, audio }) {
  return (midi === null || (typeof midi === 'string' && midi.length > 0))
    && Array.isArray(audio)
    && audio.every((id) => typeof id === 'string' && id.length > 0);
}

export function planParameterAliases(plan, limit = 2) {
  if (!Number.isInteger(limit) || limit < 0) return [];
  const aliases = [];
  for (const song of plan?.songs ?? []) {
    for (const part of song.parts ?? []) {
      for (const action of part.actions ?? []) {
        if (!['setParam', 'rampParam'].includes(action.type)) continue;
        if (typeof action.target !== 'string' || !action.target || aliases.includes(action.target)) continue;
        aliases.push(action.target);
        if (aliases.length === limit) return aliases;
      }
    }
  }
  return aliases;
}

export class ControllerAdapter {
  constructor({ actions }) {
    this.actions = actions;
  }

  async dispatch(command) {
    const verb = command?.verb;
    const method = VERB_METHODS[verb];
    if (!method) return declined(String(verb ?? ''), 'Unknown controller verb', 'controller.verb');
    if (verb === 'asset' && (typeof command.alias !== 'string' || !command.alias)) {
      return declined(verb, 'Asset controls require a non-empty alias', 'controller.asset_alias');
    }
    if (verb === 'soundcheck' && typeof command.enabled !== 'boolean') {
      return declined(verb, 'Sound Check needs enabled true or false', 'controller.sound_check_enabled');
    }
    if (verb === 'monitor' && !validMonitorSelection(monitorSelection(command))) {
      return declined(verb, 'Monitor needs one MIDI Source id or null and a list of audio Source ids', 'controller.monitor_selection');
    }
    if (verb === 'laneMute' && !(typeof command.source === 'string' && command.source
      && typeof command.muted === 'boolean')) {
      return declined(verb, 'Lane mute needs one Source and muted true or false', 'controller.lane_mute');
    }
    if (verb === 'param') {
      if (typeof command.alias !== 'string' || !command.alias) {
        return declined(verb, 'Parameter controls require a non-empty alias', 'controller.param_alias');
      }
      if (!(typeof command.value === 'number' && Number.isFinite(command.value))) {
        return declined(verb, 'Parameter controls require a finite value', 'controller.param_value');
      }
    }
    if (typeof this.actions?.[method] !== 'function') {
      return declined(verb, `Controller action is unavailable: ${verb}`, 'controller.unavailable');
    }
    try {
      const result = await this.actions[method](...argumentsFor(command));
      if (result === false) return declined(verb, FALSE_REASONS[verb]);
      return performed(verb, result);
    } catch (error) {
      const serialized = serializeError(error, {
        defaultCode: 'controller.failed',
        defaultMessage: 'Controller action failed',
      });
      return declined(verb, serialized.message, serialized.code, serialized);
    }
  }

  start() { return this.dispatch({ verb: 'start' }); }

  toggle() { return this.dispatch({ verb: 'toggle' }); }

  reset() { return this.dispatch({ verb: 'reset' }); }

  previous() { return this.dispatch({ verb: 'previous' }); }

  next() { return this.dispatch({ verb: 'next' }); }

  hold() { return this.dispatch({ verb: 'hold' }); }

  continue() { return this.dispatch({ verb: 'continue' }); }

  skip() { return this.dispatch({ verb: 'skip' }); }

  cancel() { return this.dispatch({ verb: 'cancel' }); }

  rerecord() { return this.dispatch({ verb: 'rerecord' }); }

  panic() { return this.dispatch({ verb: 'panic' }); }

  asset(alias) { return this.dispatch({ verb: 'asset', alias }); }

  param(alias, value) { return this.dispatch({ verb: 'param', alias, value }); }
}
