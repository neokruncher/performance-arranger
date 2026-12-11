import assert from 'node:assert/strict';
import test from 'node:test';
import { CASES, judgeTemplateOpen } from '../harness/live/template-portability-probe.mjs';

const project = '/scratch/test-show-persist Project';
const byId = Object.fromEntries(CASES.map((testCase) => [testCase.id, testCase]));
const onlineGroove = {
  hasClip: true,
  fileIdentity: `${project}/Samples/arranger-demo-groove.wav`,
  exists: true,
};

test('the probe opens the Starter, the Demo, and the Demo without Samples/ as its control', () => {
  assert.deepEqual(CASES.map(({ id, groove, samples }) => [id, groove, samples]), [
    ['starter', null, false],
    ['demo', 'online', true],
    ['demo-without-samples', 'not-online', false],
  ]);
});

test('a handed-off runtime with the template plan passes; the Starter has no groove to judge', () => {
  const result = judgeTemplateOpen({
    testCase: byId.starter, handoff: true, planName: byId.starter.planName, projectDirectory: project,
  });
  assert.deepEqual(result.reasons, []);
  assert.equal(result.grooveOnline, null);
});

test('no runtime handoff means the device reference did not resolve', () => {
  const result = judgeTemplateOpen({ testCase: byId.starter, handoff: false, projectDirectory: project });
  assert.equal(result.ok, false);
  assert.match(result.reasons.join('\n'), /never handed off/u);
});

test('the wrong plan is named', () => {
  const result = judgeTemplateOpen({
    testCase: byId.demo, handoff: true, planName: 'Starter Show', groove: onlineGroove, projectDirectory: project,
  });
  assert.equal(result.ok, false);
  assert.match(result.reasons.join('\n'), /loaded plan "Starter Show"/u);
});

test('the Demo groove must be a clip whose file exists inside the Project', () => {
  const base = { testCase: byId.demo, handoff: true, planName: byId.demo.planName, projectDirectory: project };
  assert.equal(judgeTemplateOpen({ ...base, groove: onlineGroove }).ok, true);
  for (const groove of [
    undefined,
    { ...onlineGroove, hasClip: false },
    { ...onlineGroove, fileIdentity: '' },
    { ...onlineGroove, exists: false },
    { ...onlineGroove, fileIdentity: '/Users/someone/code/performance-arranger/template/Samples/arranger-demo-groove.wav' },
    { ...onlineGroove, fileIdentity: `${project} Copy/Samples/arranger-demo-groove.wav` },
  ]) {
    const result = judgeTemplateOpen({ ...base, groove });
    assert.equal(result.ok, false, JSON.stringify(groove));
    assert.match(result.reasons.join('\n'), /not online inside the Project/u);
  }
});

test('the control fails when its groove check passes anyway', () => {
  const base = {
    testCase: byId['demo-without-samples'], handoff: true, planName: byId.demo.planName, projectDirectory: project,
  };
  assert.equal(judgeTemplateOpen({ ...base, groove: { ...onlineGroove, exists: false } }).ok, true);
  const blind = judgeTemplateOpen({ ...base, groove: onlineGroove });
  assert.equal(blind.ok, false);
  assert.match(blind.reasons.join('\n'), /cannot see an offline sample/u);
});
