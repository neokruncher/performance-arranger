import assert from 'node:assert/strict';
import test from 'node:test';
import { representativeFixedPoolShow } from '../fixtures/representative-12-bars.js';
import { PlanHistory } from './commands.js';
import {
  analyzePlanForEditor,
  deduplicateEditorIssues,
} from './editor-analysis.js';

function reorderedLibraryWithInvalidAction() {
  const show = representativeFixedPoolShow();
  const opener = structuredClone(show.songs[0]);
  opener.id = 'opener';
  opener.name = 'Opening Song';
  const finale = structuredClone(show.songs[0]);
  finale.id = 'finale';
  finale.name = 'Off-screen Finale';
  finale.parts[0].actions.unshift({
    id: 'early-guitar',
    type: 'playLoop',
    bar: 1,
    durationBars: 1,
    source: 'Guitar',
    loop: 'Guitar A',
    quantization: 'bar',
    warningBars: 0,
  });
  return {
    schemaVersion: 3,
    rig: show.rig,
    warningBars: show.warningBars,
    // Library order deliberately differs from the active Set order.
    songs: [finale, opener],
    sets: [{ id: 'set-1', name: 'Reordered Set', songIds: ['opener', 'finale'] }],
    activeSetId: 'set-1',
  };
}

test('editor findings use stable Song, Part, and Action identity across ordering', () => {
  const state = new PlanHistory(reorderedLibraryWithInvalidAction()).state();
  assert.deepEqual(state.plan.songs.map(({ id }) => id), ['opener', 'finale']);
  const finding = state.analysis.issues.find(({ code }) => code === 'loop.play_before_record');
  assert.deepEqual({
    songId: finding.songId,
    songName: finding.songName,
    partId: finding.partId,
    partName: finding.partName,
    actionId: finding.actionId,
  }, {
    songId: 'finale',
    songName: 'Off-screen Finale',
    partId: 'build',
    partName: 'Build',
    actionId: 'early-guitar',
  });

  const reversed = structuredClone(state.plan);
  reversed.songs.reverse();
  const reorderedFinding = analyzePlanForEditor(reversed).issues
    .find(({ code }) => code === 'loop.play_before_record');
  assert.equal(reorderedFinding.issueId, finding.issueId);
});

test('editor findings deduplicate schema and analysis copies by stable identity', () => {
  const show = representativeFixedPoolShow();
  show.songs[0].parts[0].actions.push({
    id: 'empty-cue', type: 'cue', bar: 1, quantization: 'bar', warningBars: 0, text: '',
  });
  const state = new PlanHistory(show).state();
  const schema = state.validation.errors.find(({ code }) => code === 'cue.text');
  const analysis = state.analysis.issues.find(({ code }) => code === 'cue.text');
  assert.deepEqual({
    songId: analysis.songId,
    songName: analysis.songName,
    partId: analysis.partId,
    partName: analysis.partName,
    actionId: analysis.actionId,
  }, {
    songId: 'twelve-bars',
    songName: 'Twelve Bars',
    partId: 'build',
    partName: 'Build',
    actionId: 'empty-cue',
  });
  assert.equal(schema.issueId, analysis.issueId);
  assert.deepEqual(deduplicateEditorIssues([schema, analysis]), [schema]);
});
