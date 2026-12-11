export function createHarnessRequestHandler({
  onCommand = async (command) => command,
  onAdapterFault,
} = {}) {
  return async (request, response, { readJsonBody, writeJson }) => {
    if (request.method !== 'POST') return false;
    if (request.url === '/harness/adapter-fault' && onAdapterFault) {
      try {
        const body = await readJsonBody(request);
        writeJson(response, 200, { ok: true, result: onAdapterFault(body ?? {}) });
      } catch (error) {
        writeJson(response, 422, {
          error: error?.code ?? 'invalid_fault',
          details: error?.details ?? {},
        });
      }
      return true;
    }
    if (request.url !== '/cmd') return false;
    try {
      const command = await readJsonBody(request);
      const result = await onCommand(command);
      writeJson(response, 200, { ok: true, result });
    } catch (error) {
      const status = error?.message === 'request_too_large'
        ? 413
        : error?.code === 'adapter.timeout' ? 504 : 422;
      writeJson(response, status, {
        error: error?.code ?? 'invalid_command',
        details: error?.details ?? {},
      });
    }
    return true;
  };
}
