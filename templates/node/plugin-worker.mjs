import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';

if (!parentPort) {
  throw new Error('plugin-worker must be executed inside worker_threads');
}

const {
  pluginId,
  version,
  installPath,
  entryFilePath,
  storageDir,
  permissions = [],
  routes = [],
} = workerData;

const ctx = Object.freeze({
  pluginId,
  version,
  installPath,
  storageDir,
  permissions: Object.freeze([...permissions]),
  routes: Object.freeze(routes.map((r) => ({ ...r }))),
  env: Object.freeze({ ...process.env }),
});

let pluginModule;

try {
  pluginModule = await import(pathToFileURL(entryFilePath).href);
  if (typeof pluginModule.handle !== 'function') {
    throw new Error('Plugin entrypoint must export a handle(req) function');
  }
  if (typeof pluginModule.register === 'function') {
    await pluginModule.register(ctx);
  }
  parentPort.postMessage({ type: 'ready' });
} catch (err) {
  parentPort.postMessage({
    type: 'init-error',
    message: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
}

parentPort.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'teardown') {
    try {
      if (typeof pluginModule.teardown === 'function') {
        await pluginModule.teardown(ctx);
      }
    } catch {
      // Ignore plugin teardown errors before Worker.terminate()
    }
    parentPort.postMessage({ type: 'teardown-done', requestId: msg.requestId });
    return;
  }

  if (msg.type === 'request') {
    const { requestId, req } = msg;
    try {
      const rawRes = await pluginModule.handle(req, ctx);
      const status = Number.isInteger(rawRes?.status) ? rawRes.status : 200;
      const headers = {};
      if (rawRes?.headers && typeof rawRes.headers === 'object') {
        for (const [k, v] of Object.entries(rawRes.headers)) {
          if (v !== undefined && v !== null) {
            headers[String(k).toLowerCase()] = String(v);
          }
        }
      }
      parentPort.postMessage({
        type: 'response',
        requestId,
        result: {
          status,
          headers,
          body: rawRes?.body ?? null,
        },
      });
    } catch (err) {
      parentPort.postMessage({
        type: 'response',
        requestId,
        error: {
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }
});
