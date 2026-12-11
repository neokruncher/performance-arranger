import { spawn } from 'node:child_process';
import { templateDemoShow } from '../../core/fixtures/demo-template.js';
import { startFakeEventServer } from './fake-event-server.mjs';

// S3d: `--editor` opens the fake server's editor on the Demo template and
// keeps it running until Ctrl-C, for a walk of the palette.
const editor = process.argv.includes('--editor');
const eventServer = await startFakeEventServer(editor ? { plan: templateDemoShow(), catalogueFromPlan: true } : {});
const browser = spawn('open', [editor ? eventServer.editorBootstrapUrl : eventServer.bootstrapUrl], {
  detached: true,
  stdio: 'ignore',
});
browser.unref();

if (editor) {
  console.log('The editor is open on the Demo template (fake server). Ctrl-C to stop.');
  process.on('SIGINT', async () => {
    await eventServer.close();
    process.exit(0);
  });
} else {
  console.log('Northern Lights HUD demo is replaying in the system browser.');
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  await eventServer.replay();
  await new Promise((resolve) => setTimeout(resolve, 4_000));
  await eventServer.close();
}
