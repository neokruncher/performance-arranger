import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = await readFile('harness/observer/ArrangerObserver/__init__.py', 'utf8');
const loader = await readFile(
  'harness/observer/ArrangerObserver/device_load_probe.py',
  'utf8',
);
const reloader = await readFile(
  'harness/observer/ArrangerObserver/device_reload_probe.py',
  'utf8',
);
const build = JSON.parse(await readFile(
  'harness/observer/ArrangerObserver/build.json',
  'utf8',
));

test('M12 observer build, exact-set heartbeat, and command directories are pinned', () => {
  assert.match(source, new RegExp(`BUILD = ["']${build.build}["']`, 'u'));
  assert.match(source, /"authority": "exact-set"/u);
  assert.match(source, /COMMANDS_DIR = os\.path\.join\(OUT_DIR, "cmd"\)/u);
  assert.match(source, /RESULTS_DIR = os\.path\.join\(OUT_DIR, "res"\)/u);
  for (const operation of [
    'dump', 'load_device', 'reload_device', 'delete_tracks_with_prefix', 'rename', 'reset',
  ]) {
    assert.match(source, new RegExp(`"${operation}"`, 'u'));
  }
  assert.doesNotMatch(source, /operation == "platform_probe"/u);
  assert.doesNotMatch(source, /operation == "dismiss_save_dialog"/u);
  assert.match(source, /os\.remove\(command_file\)/u);
});

test('observer mutations remain exact-Set and current-ARR-name scoped', () => {
  assert.match(source, /command\.get\("expectedSetPath"\) != actual_path/u);
  assert.match(source, /not prefix\.startswith\("ARR-"\)/u);
  assert.match(source, /current_name = str\(current\.name\)/u);
  assert.match(source, /current_name\.startswith\(prefix\)/u);
  assert.match(source, /song\.delete_track\(index\)/u);
  assert.match(source, /def _reset\(self\):/u);
  assert.match(source, /song\.stop_playing\(\)/u);
  assert.match(source, /self\._delete_tracks_with_prefix\(\{"prefix": "ARR-"\}\)/u);
  assert.match(source, /def _rename\(self, args\):/u);
  assert.match(source, /not expected_name\.startswith\("ARR-"\)/u);
  assert.match(source, /not new_name\.startswith\("ARR-"\)/u);
  assert.match(source, /current_name != expected_name/u);
  assert.match(source, /current\.name = new_name/u);
  assert.match(source, /readback = str\(song\.tracks\[index\]\.name\)/u);
});

test('observer dump independently witnesses M9 binding and preflight fields', () => {
  for (const field of [
    '"index": index',
    '"isFrozen"',
    '"currentInputRouting"',
    '"currentOutputRouting"',
    '"originalName"',
  ]) assert.match(source, new RegExp(field, 'u'));
  assert.match(source, /armed = bool\(track\.arm\)[\s\S]*except RuntimeError:[\s\S]*armed = False/u);
});

test('device cold-load accepts only the configured exact Arranger staging file', () => {
  assert.match(loader, /TRACK_NAME = "ARR-Control"/u);
  assert.match(loader, /devicePath/u);
  assert.match(loader, /STAGING_SUFFIX = "\/Max for Live Devices\/Arranger\/Arranger\.amxd"/u);
  assert.match(loader, /not normalized_requested\.endswith\(STAGING_SUFFIX\)/u);
  assert.match(loader, /os\.path\.isfile\(requested_path\)/u);
  assert.match(loader, /self\._is_staging_uri\(match\[2\]\)/u);
  assert.match(loader, /browser\.load_item\(self\._browser_item\)/u);
  assert.match(loader, /str\(current\.name\)\.startswith\("ARR-"\)/u);
});

test('device reload is confined to the exact ARR-Control device and undo-restores state', () => {
  assert.match(reloader, /TRACK_NAME = "ARR-Control"/u);
  assert.match(reloader, /DEVICE_NAME = "Arranger"/u);
  assert.match(reloader, /current_name != TRACK_NAME/u);
  assert.match(reloader, /current_name\.startswith\("ARR-"\)/u);
  assert.match(reloader, /track\.delete_device\(device_index\)/u);
  assert.match(reloader, /self\._song\.undo\(\)/u);
  assert.match(reloader, /len\(matches\) != 1/u);
});

test('heartbeat and logs are atomic, fresh, and token-redacted', () => {
  assert.match(source, /"build": BUILD/u);
  assert.match(source, /"liveVersion":/u);
  assert.match(source, /"setPath":/u);
  assert.match(source, /"observedAtUnixMs":/u);
  assert.match(source, /os\.replace\(tmp, HEARTBEAT_FILE\)/u);
  assert.match(source, /"\[REDACTED\]"/u);
  assert.match(source, /encode\("utf-8", "replace"\)/u);
});

test('observer terminates a failed active probe and malformed command before accepting the next command', () => {
  const script = String.raw`
import json
import os
import sys
import tempfile
import types

sys.modules["Live"] = types.ModuleType("Live")
sys.path.insert(0, sys.argv[1])
import ArrangerObserver as observer_module

class FailedProbe(object):
    _command_id = "failed-probe"
    _result = {"operation": "load_device"}
    def advance(self):
        raise RuntimeError("probe exploded")

with tempfile.TemporaryDirectory() as directory:
    commands = os.path.join(directory, "cmd")
    results = os.path.join(directory, "res")
    os.makedirs(commands)
    os.makedirs(results)
    observer_module.COMMANDS_DIR = commands
    observer_module.RESULTS_DIR = results

    owner = observer_module.ArrangerObserver.__new__(observer_module.ArrangerObserver)
    owner.build = observer_module.BUILD
    owner._active = FailedProbe()
    owner._poll_command()
    assert owner._active is None
    with open(os.path.join(results, "failed-probe.json"), encoding="utf-8") as handle:
        failed = json.load(handle)
    assert failed["ok"] is False and failed["commandId"] == "failed-probe"

    malformed_file = os.path.join(commands, "malformed-command.json")
    with open(malformed_file, "w", encoding="utf-8") as handle:
        handle.write('{"commandId":"malformed-command",')
    owner._poll_command()
    with open(os.path.join(results, "malformed-command.json"), encoding="utf-8") as handle:
        malformed = json.load(handle)
    assert malformed["ok"] is False and malformed["commandId"] == "malformed-command"

    owner._validate_command = lambda command: None
    owner._dump = lambda: {"continued": True}
    valid_file = os.path.join(commands, "valid-command.json")
    with open(valid_file, "w", encoding="utf-8") as handle:
        json.dump({"commandId": "valid-command", "operation": "dump"}, handle)
    owner._poll_command()
    with open(os.path.join(results, "valid-command.json"), encoding="utf-8") as handle:
        valid = json.load(handle)
    assert valid["ok"] is True and valid["continued"] is True
`;
  const result = spawnSync('python3', ['-c', script, 'harness/observer'], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
