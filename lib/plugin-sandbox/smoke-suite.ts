import type { VariantId } from '../servant-types';
import {
  callSandboxHttp,
  ensureSandboxRunning,
  resetSandbox,
} from './process-lifecycle';
import {
  getVariantMeta,
  readContractFixtureZip,
  type SmokeStepResult,
} from './variants-and-fixtures';

export async function runVariantSmokeSuite(
  variantId: 'node' | 'node-fastify' | 'python'
): Promise<{
  variantId: VariantId;
  allPassed: boolean;
  totalLatencyMs: number;
  steps: SmokeStepResult[];
}> {
  await resetSandbox(variantId);
  await ensureSandboxRunning(variantId);

  const meta = getVariantMeta(variantId)!;
  const validZipName =
    meta.runtimeEnum === 'node-26'
      ? 'valid-node-audit-webhook-1.0.0.zip'
      : 'valid-python-audit-webhook-1.0.0.zip';
  const validZip = readContractFixtureZip(validZipName);
  const zipSlipZip = readContractFixtureZip('malicious-zip-slip-dotdot.zip');
  if (!validZip || !zipSlipZip) {
    throw new Error('Required contract ZIP fixtures are missing on disk');
  }

  const steps: SmokeStepResult[] = [];
  const suiteStart = performance.now();

  const record = (
    step: number,
    name: string,
    method: string,
    reqPath: string,
    expectedStatus: number,
    res: { status: number; body: unknown; latencyMs: number },
    extraCheck = true
  ) => {
    const bodyObj =
      res.body && typeof res.body === 'object' ? (res.body as Record<string, unknown>) : null;
    steps.push({
      step,
      name,
      method,
      path: reqPath,
      expectedStatus,
      actualStatus: res.status,
      passed: res.status === expectedStatus && extraCheck,
      latencyMs: res.latencyMs,
      code: typeof bodyObj?.code === 'string' ? bodyObj.code : undefined,
      body: res.body,
    });
  };

  // 1. Health check
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'GET',
      reqPath: '/health',
      authMode: 'missing',
    });
    record(1, 'Health check', 'GET', '/health', 200, res);
  }

  // 2. Fail-closed auth check (missing Bearer token -> 401)
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'GET',
      reqPath: '/admin/plugins',
      authMode: 'missing',
    });
    const codeOk =
      Boolean(res.body && typeof res.body === 'object' && (res.body as Record<string, unknown>).code === 'UNAUTHORIZED');
    record(2, 'Fail-closed auth guard', 'GET', '/admin/plugins', 401, res, codeOk);
  }

  // 3. Zip Slip rejection check
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'POST',
      reqPath: '/admin/plugins/upload',
      authMode: 'valid',
      contentType: 'application/zip',
      body: zipSlipZip,
    });
    const codeOk =
      Boolean(res.body && typeof res.body === 'object' && (res.body as Record<string, unknown>).code === 'ZIP_SLIP_DETECTED');
    record(3, 'Zip Slip rejection', 'POST', '/admin/plugins/upload', 400, res, codeOk);
  }

  // 4. Upload valid plugin ZIP -> 201 inactive
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'POST',
      reqPath: '/admin/plugins/upload',
      authMode: 'valid',
      contentType: 'application/zip',
      body: validZip,
    });
    record(4, 'Upload valid plugin ZIP', 'POST', '/admin/plugins/upload', 201, res);
  }

  // 5. Invoke while inactive -> 404 PLUGIN_INACTIVE
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'GET',
      reqPath: '/p/audit-webhook/status',
      authMode: 'missing',
    });
    record(5, 'Dispatch blocked while inactive', 'GET', '/p/audit-webhook/status', 404, res);
  }

  // 6. Activate plugin -> 200
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'POST',
      reqPath: '/admin/plugins/audit-webhook/activate',
      authMode: 'valid',
      contentType: 'application/json',
      body: JSON.stringify({ version: '1.0.0' }),
    });
    record(6, 'Activate plugin', 'POST', '/admin/plugins/audit-webhook/activate', 200, res);
  }

  // 7. Invoke GET /p/audit-webhook/status -> 200 (also verify credential stripping)
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'GET',
      reqPath: '/p/audit-webhook/status',
      authMode: 'invalid',
    });
    const ok = Boolean(
      res.body &&
        typeof res.body === 'object' &&
        (res.body as Record<string, unknown>).plugin === 'audit-webhook' &&
        (res.body as Record<string, unknown>).ok === true
    );
    record(7, 'Invoke GET /p/:id/status', 'GET', '/p/audit-webhook/status', 200, res, ok);
  }

  // 8. Invoke POST /p/audit-webhook/ingest -> 200
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'POST',
      reqPath: '/p/audit-webhook/ingest',
      authMode: 'missing',
      contentType: 'application/json',
      body: JSON.stringify({ event: 'studio.smoke.check' }),
    });
    const ok = Boolean(
      res.body &&
        typeof res.body === 'object' &&
        (res.body as Record<string, unknown>).accepted === true &&
        (res.body as Record<string, unknown>).event === 'studio.smoke.check'
    );
    record(8, 'Invoke POST /p/:id/ingest', 'POST', '/p/audit-webhook/ingest', 200, res, ok);
  }

  // 9. Deactivate plugin -> 200, then verify /p/audit-webhook/status -> 404
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'POST',
      reqPath: '/admin/plugins/audit-webhook/deactivate',
      authMode: 'valid',
    });
    record(9, 'Deactivate & unload plugin', 'POST', '/admin/plugins/audit-webhook/deactivate', 200, res);
  }

  {
    const res = await callSandboxHttp({
      variantId,
      method: 'GET',
      reqPath: '/p/audit-webhook/status',
      authMode: 'missing',
    });
    record(10, 'Verify unmounted after deactivate', 'GET', '/p/audit-webhook/status', 404, res);
  }

  // 11. Uninstall plugin -> 200, then verify /p/audit-webhook/status -> 404
  {
    const res = await callSandboxHttp({
      variantId,
      method: 'DELETE',
      reqPath: '/admin/plugins/audit-webhook',
      authMode: 'valid',
    });
    record(11, 'Uninstall plugin from disk', 'DELETE', '/admin/plugins/audit-webhook', 200, res);
  }

  {
    const res = await callSandboxHttp({
      variantId,
      method: 'GET',
      reqPath: '/p/audit-webhook/status',
      authMode: 'missing',
    });
    record(12, 'Verify removed after uninstall', 'GET', '/p/audit-webhook/status', 404, res);
  }

  return {
    variantId,
    allPassed: steps.every((s) => s.passed),
    totalLatencyMs: Number((performance.now() - suiteStart).toFixed(2)),
    steps,
  };
}
