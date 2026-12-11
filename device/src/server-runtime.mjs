import * as Max from 'max-api';
import { reuseChromeEditorTab } from './editor-tab.mjs';
import { runRuntime } from './runtime-main.mjs';

// Take traces are opt-in (Series CY1, 2026-09-22): on by default they made
// 95 % of the bridge calls in a 65-minute Techno set session. The rig walk
// that wants them launches Live with ARRANGER_TAKE_TRACES=on (docs/developer-guide.md).
await runRuntime({
  Max,
  reuseEditorTab: reuseChromeEditorTab,
  takeTraces: process.env.ARRANGER_TAKE_TRACES === 'on',
});
