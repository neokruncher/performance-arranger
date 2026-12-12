// The numbered areas drawn on the user guide's two labelled pictures. The
// numbers and labels are the same ones the guide's section headings carry.
export const SET_EDITOR_CALLOUTS = Object.freeze([
  { number: 1, label: 'Header', selector: '.app-header' },
  { number: 2, label: 'Chips', selector: '[data-testid="chip-panel"]' },
  { number: 3, label: 'Setlist', selector: '.set-block' },
  { number: 4, label: 'Song list', selector: '.song-block' },
  { number: 5, label: 'Song settings', selector: '[data-testid="song-arranger"] .section-header' },
  { number: 6, label: 'Parts', selector: '[data-testid="part-tabs"]' },
  { number: 7, label: 'The Part grid', selector: '[data-testid="action-grid"]' },
  {
    number: 8, label: 'Song Lane Assignments',
    selectors: ['[data-testid="song-scope"] .song-reference-section'],
  },
  { number: 9, label: 'Inputs', selector: '[data-testid="source-bank"]' },
  { number: 10, label: 'Prerecorded Clips', selector: '[data-testid="asset-bank"]' },
  { number: 11, label: 'Preflight', selector: '[data-testid="preflight"]', badge: 'bottom' },
]);

export const PERFORMER_CALLOUTS = Object.freeze([
  { number: 1, label: 'The big panel', selector: '[data-testid="cue"]' },
  {
    number: 2, label: 'Next to it',
    selectors: ['[data-testid="beat-cell"]', '[data-testid="status"]'],
  },
  { number: 3, label: 'The small buttons along the top', selector: '.header-transport' },
  { number: 4, label: 'The monitor buttons', selector: '[data-testid="monitor-rail"]' },
  { number: 5, label: 'The timeline', selector: '[data-testid="song-layout"]' },
  { number: 6, label: 'The set list', selector: '[data-testid="set-list"]' },
]);
