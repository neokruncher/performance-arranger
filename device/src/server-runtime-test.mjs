import * as Max from 'max-api';
import { createHarnessRequestHandler } from './harness-command-route.mjs';
import { runRuntime } from './runtime-main.mjs';

await runRuntime({
  Max,
  createExtraRequest: ({ requestAdapter, setAdapterFault }) => createHarnessRequestHandler({
    onCommand: requestAdapter,
    onAdapterFault: setAdapterFault,
  }),
});
