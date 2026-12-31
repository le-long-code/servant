import { NextRequest, NextResponse } from 'next/server';
import { PLUGIN_SECURITY_LIMITS, type PluginRuntimeId } from '@/lib/plugin-contract';
import {
  buildCustomPluginZip,
  callSandboxHttp,
  getSandboxDataDir,
  getVariantMeta,
  inspectZipArchive,
  isHostRunnableVariant,
  listContractFixtures,
  readContractFixtureZip,
  resetSandbox,
  runVariantSmokeSuite,
  SANDBOX_VARIANTS,
} from '@/lib/plugin-sandbox';

export const runtime = 'nodejs';

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;
const SUBPATH_RE = /^\/(?!.*\.\.)[a-zA-Z0-9/_.:-]*$/;
const ALLOWED_INVOKE_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);

function sanitizeSubpath(raw: string | undefined): string | null {
  const trimmed = (raw ?? '/status').trim();
  const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  if (!SUBPATH_RE.test(normalized) || normalized.length > 256) {
    return null;
  }
  return normalized;
}

export async function GET(req: NextRequest) {
  try {
    const variantId = req.nextUrl.searchParams.get('variant') || 'node';
    const meta = getVariantMeta(variantId);
    if (!meta) {
      return NextResponse.json({ error: 'Unknown variant id' }, { status: 400 });
    }

    const fixtures = listContractFixtures();
    let registry: unknown = { schemaVersion: 1, revision: 0, plugins: [] };

    if (isHostRunnableVariant(variantId)) {
      const listRes = await callSandboxHttp({
        variantId,
        method: 'GET',
        reqPath: '/admin/plugins',
        authMode: 'valid',
      });
      registry = listRes.body;
    }

    return NextResponse.json({
      variant: meta,
      variants: SANDBOX_VARIANTS,
      fixtures,
      sandboxDataDir: getSandboxDataDir(variantId),
      registry,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unable to query plugin sandbox' },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const contentType = (req.headers.get('content-type') || '').toLowerCase();

    // Handle multipart/form-data file upload from browser
    if (contentType.includes('multipart/form-data')) {
      const formData = await req.formData();
      const action = String(formData.get('action') || 'upload-file');
      const variantId = String(formData.get('variantId') || 'node');
      const authModeRaw = String(formData.get('authMode') || 'valid');
      if (authModeRaw !== 'valid' && authModeRaw !== 'missing' && authModeRaw !== 'invalid') {
        return NextResponse.json({ error: 'Invalid authMode' }, { status: 400 });
      }
      const authMode: 'valid' | 'missing' | 'invalid' = authModeRaw;

      const meta = getVariantMeta(variantId);
      if (!meta) {
        return NextResponse.json({ error: 'Unknown variant id' }, { status: 400 });
      }

      const file = formData.get('file');
      if (!(file instanceof File)) {
        return NextResponse.json({ error: 'Missing .zip file in form data' }, { status: 400 });
      }

      if (file.size > PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_ZIP_BYTES + 256 * 1024) {
        return NextResponse.json(
          {
            mode: 'live',
            request: { method: 'POST', path: '/admin/plugins/upload', authMode },
            response: {
              status: 413,
              latencyMs: 0,
              body: {
                error: true,
                code: 'ARCHIVE_TOO_LARGE',
                message: `Upload exceeds ${PLUGIN_SECURITY_LIMITS.MAX_PLUGIN_ZIP_BYTES} byte limit`,
              },
            },
          },
          { status: 200 }
        );
      }

      const zipBuffer = Buffer.from(await file.arrayBuffer());
      const inspection = inspectZipArchive(zipBuffer);

      if (action === 'inspect-file' || !isHostRunnableVariant(variantId)) {
        return NextResponse.json({
          mode: 'inspect-only',
          variant: meta,
          inspection,
        });
      }

      const res = await callSandboxHttp({
        variantId,
        method: 'POST',
        reqPath: '/admin/plugins/upload',
        authMode,
        contentType: 'application/zip',
        body: zipBuffer,
      });

      const listRes = await callSandboxHttp({
        variantId,
        method: 'GET',
        reqPath: '/admin/plugins',
        authMode: 'valid',
      });

      return NextResponse.json({
        mode: 'live',
        request: { method: 'POST', path: '/admin/plugins/upload', authMode },
        response: res,
        inspection,
        registry: listRes.body,
      });
    }

    const body = (await req.json()) as Record<string, unknown>;
    const action = typeof body.action === 'string' ? body.action : '';
    const variantId = typeof body.variantId === 'string' ? body.variantId : 'node';
    const authModeRaw = typeof body.authMode === 'string' ? body.authMode : 'valid';
    if (authModeRaw !== 'valid' && authModeRaw !== 'missing' && authModeRaw !== 'invalid') {
      return NextResponse.json({ error: 'Invalid authMode' }, { status: 400 });
    }
    const authMode: 'valid' | 'missing' | 'invalid' = authModeRaw;

    const meta = getVariantMeta(variantId);
    if (!meta) {
      return NextResponse.json({ error: 'Unknown variant id' }, { status: 400 });
    }

    if (action === 'inspect-fixture') {
      const fixtureName = typeof body.fixtureName === 'string' ? body.fixtureName : '';
      const zipBuffer = readContractFixtureZip(fixtureName);
      if (!zipBuffer) {
        return NextResponse.json({ error: 'Unknown or missing ZIP fixture' }, { status: 404 });
      }
      return NextResponse.json({
        mode: 'inspect-only',
        fixtureName,
        inspection: inspectZipArchive(zipBuffer),
      });
    }

    if (!isHostRunnableVariant(variantId)) {
      return NextResponse.json(
        {
          error: `${meta.label} requires Docker for live execution. Run "${meta.dockerCommand}" locally or switch to Node.js 26, Fastify 5, or Python 3.15 for live host testing.`,
        },
        { status: 400 }
      );
    }

    if (action === 'list') {
      const res = await callSandboxHttp({
        variantId,
        method: 'GET',
        reqPath: '/admin/plugins',
        authMode,
      });
      const currentRegistry =
        authMode === 'valid'
          ? res.body
          : (
              await callSandboxHttp({
                variantId,
                method: 'GET',
                reqPath: '/admin/plugins',
                authMode: 'valid',
              })
            ).body;
      return NextResponse.json({
        mode: 'live',
        request: { method: 'GET', path: '/admin/plugins', authMode },
        response: res,
        registry: currentRegistry,
      });
    }

    if (action === 'reset') {
      await resetSandbox(variantId);
      const listRes = await callSandboxHttp({
        variantId,
        method: 'GET',
        reqPath: '/admin/plugins',
        authMode: 'valid',
      });
      return NextResponse.json({
        mode: 'live',
        request: { method: 'POST', path: '/sandbox/reset', authMode: 'valid' },
        response: { status: 200, latencyMs: 0, body: { reset: true, variantId } },
        registry: listRes.body,
      });
    }

    if (action === 'smoke-suite') {
      const report = await runVariantSmokeSuite(variantId);
      const listRes = await callSandboxHttp({
        variantId,
        method: 'GET',
        reqPath: '/admin/plugins',
        authMode: 'valid',
      });
      return NextResponse.json({
        mode: 'live',
        smokeReport: report,
        registry: listRes.body,
      });
    }

    if (action === 'upload-fixture') {
      const fixtureName = typeof body.fixtureName === 'string' ? body.fixtureName : '';
      const zipBuffer = readContractFixtureZip(fixtureName);
      if (!zipBuffer) {
        return NextResponse.json({ error: 'Unknown or missing ZIP fixture' }, { status: 404 });
      }
      const inspection = inspectZipArchive(zipBuffer);
      const res = await callSandboxHttp({
        variantId,
        method: 'POST',
        reqPath: '/admin/plugins/upload',
        authMode,
        contentType: 'application/zip',
        body: zipBuffer,
      });
      const listRes = await callSandboxHttp({
        variantId,
        method: 'GET',
        reqPath: '/admin/plugins',
        authMode: 'valid',
      });
      return NextResponse.json({
        mode: 'live',
        request: { method: 'POST', path: `/admin/plugins/upload (${fixtureName})`, authMode },
        response: res,
        inspection,
        registry: listRes.body,
      });
    }

    if (action === 'upload-custom') {
      const id = typeof body.id === 'string' ? body.id : '';
      const name = typeof body.name === 'string' ? body.name : '';
      const version = typeof body.version === 'string' ? body.version : '1.0.0';
      const runtimeId = (typeof body.runtime === 'string' ? body.runtime : meta.runtimeEnum) as PluginRuntimeId;
      const code = typeof body.code === 'string' ? body.code : '';
      const packed = buildCustomPluginZip({
        id,
        name,
        version,
        runtime: runtimeId,
        code,
      });
      if (!packed.ok) {
        return NextResponse.json(
          {
            mode: 'live',
            request: { method: 'POST', path: '/admin/plugins/upload (custom)', authMode },
            response: {
              status: 422,
              latencyMs: 0,
              body: {
                error: true,
                code: 'INVALID_MANIFEST',
                message: 'Custom plugin manifest validation failed',
                details: packed.errors,
              },
            },
          },
          { status: 200 }
        );
      }

      const res = await callSandboxHttp({
        variantId,
        method: 'POST',
        reqPath: '/admin/plugins/upload',
        authMode,
        contentType: 'application/zip',
        body: packed.zipBuffer,
      });
      const listRes = await callSandboxHttp({
        variantId,
        method: 'GET',
        reqPath: '/admin/plugins',
        authMode: 'valid',
      });
      return NextResponse.json({
        mode: 'live',
        request: { method: 'POST', path: '/admin/plugins/upload (custom.zip)', authMode },
        response: res,
        inspection: inspectZipArchive(packed.zipBuffer),
        registry: listRes.body,
      });
    }

    if (action === 'activate' || action === 'deactivate' || action === 'uninstall') {
      const pluginId = typeof body.pluginId === 'string' ? body.pluginId.trim() : '';
      if (!PLUGIN_ID_RE.test(pluginId)) {
        return NextResponse.json({ error: 'Invalid pluginId' }, { status: 400 });
      }
      const encodedId = encodeURIComponent(pluginId);

      let method = 'POST';
      let reqPath = `/admin/plugins/${encodedId}/activate`;
      let reqBody: string | undefined;

      if (action === 'activate') {
        const version = typeof body.version === 'string' ? body.version.trim() : undefined;
        reqBody = version ? JSON.stringify({ version }) : '{}';
      } else if (action === 'deactivate') {
        reqPath = `/admin/plugins/${encodedId}/deactivate`;
      } else {
        method = 'DELETE';
        reqPath = `/admin/plugins/${encodedId}`;
      }

      const res = await callSandboxHttp({
        variantId,
        method,
        reqPath,
        authMode,
        contentType: reqBody ? 'application/json' : undefined,
        body: reqBody,
      });
      const listRes = await callSandboxHttp({
        variantId,
        method: 'GET',
        reqPath: '/admin/plugins',
        authMode: 'valid',
      });
      return NextResponse.json({
        mode: 'live',
        request: { method, path: reqPath, authMode },
        response: res,
        registry: listRes.body,
      });
    }

    if (action === 'invoke') {
      const pluginId = typeof body.pluginId === 'string' ? body.pluginId.trim() : '';
      if (!PLUGIN_ID_RE.test(pluginId)) {
        return NextResponse.json({ error: 'Invalid pluginId' }, { status: 400 });
      }
      const subpath = sanitizeSubpath(typeof body.subpath === 'string' ? body.subpath : '/status');
      if (!subpath) {
        return NextResponse.json({ error: 'Invalid subpath' }, { status: 400 });
      }
      const invokeMethod = (typeof body.method === 'string' ? body.method : 'GET').toUpperCase();
      if (!ALLOWED_INVOKE_METHODS.has(invokeMethod)) {
        return NextResponse.json({ error: 'Invalid HTTP method' }, { status: 400 });
      }

      const reqPath = `/p/${encodeURIComponent(pluginId)}${subpath}`;
      const hasBody = invokeMethod !== 'GET' && invokeMethod !== 'HEAD';
      const payloadStr =
        hasBody && typeof body.payload === 'string' && body.payload.trim().length > 0
          ? body.payload
          : undefined;

      const res = await callSandboxHttp({
        variantId,
        method: invokeMethod,
        reqPath,
        authMode,
        contentType: payloadStr ? 'application/json' : undefined,
        body: payloadStr,
      });
      return NextResponse.json({
        mode: 'live',
        request: { method: invokeMethod, path: reqPath, authMode },
        response: res,
      });
    }

    return NextResponse.json({ error: 'Unsupported sandbox action' }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Sandbox request failed' },
      { status: 500 }
    );
  }
}
