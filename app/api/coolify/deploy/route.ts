import { NextRequest, NextResponse } from 'next/server';
import { verifyBearerRequest } from '../../../../src/lib/auth-server.ts';
import {
  getCoolifyWebhookForDispatch,
  getOrCreateUser,
  recordDeploymentLog,
} from '../../../../src/db/queries.ts';
import { resolveAndValidateWebhookUrl } from '../../../../src/lib/webhook-security.ts';

function sanitizeResponseText(raw: string): string {
  return raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 280);
}

export async function POST(req: NextRequest) {
  const decoded = await verifyBearerRequest(req);
  if (!decoded) {
    return NextResponse.json(
      { error: 'Sign in with Google to trigger Coolify deployments.' },
      { status: 401 }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const webhookId = Number(body.webhookId);
  const runId =
    typeof body.runId === 'number' && Number.isInteger(body.runId) && body.runId > 0
      ? body.runId
      : null;

  if (!Number.isInteger(webhookId) || webhookId <= 0) {
    return NextResponse.json(
      { error: 'Valid numeric webhookId is required.' },
      { status: 400 }
    );
  }

  try {
    const user = await getOrCreateUser(
      decoded.uid,
      decoded.email ?? '',
      typeof decoded.name === 'string' ? decoded.name : ''
    );

    const webhook = await getCoolifyWebhookForDispatch(webhookId, user.id);
    if (!webhook) {
      return NextResponse.json(
        { error: 'Coolify webhook target not found.' },
        { status: 404 }
      );
    }

    const urlCheck = await resolveAndValidateWebhookUrl(webhook.targetUrl);
    if (!urlCheck.valid || !urlCheck.normalizedUrl) {
      return NextResponse.json(
        { error: urlCheck.error ?? 'Webhook target URL failed security validation.' },
        { status: 400 }
      );
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'SERVANT-Coolify-Dispatcher/1.2',
    };
    if (webhook.authHeaderToken) {
      headers['Authorization'] = `Bearer ${webhook.authHeaderToken}`;
    }

    let httpStatus = 0;
    let outcome: 'triggered' | 'failed' = 'failed';
    let responseExcerpt = '';

    try {
      const response = await fetch(urlCheck.normalizedUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          source: 'servant',
          environment: webhook.environmentLabel,
          triggeredBy: user.email,
          runId,
          triggeredAt: new Date().toISOString(),
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      });

      httpStatus = response.status;
      const rawText = await response.text();
      responseExcerpt =
        sanitizeResponseText(rawText) || `HTTP ${response.status} ${response.statusText}`;
      outcome = response.ok ? 'triggered' : 'failed';
    } catch (fetchErr) {
      httpStatus = 0;
      outcome = 'failed';
      responseExcerpt =
        fetchErr instanceof Error
          ? sanitizeResponseText(fetchErr.message)
          : 'Webhook dispatch timed out or failed';
    }

    const log = await recordDeploymentLog({
      webhookId: webhook.id,
      webhookName: webhook.name,
      environmentLabel: webhook.environmentLabel,
      triggeredByUserId: user.id,
      triggeredByEmail: user.email,
      runId,
      httpStatus,
      outcome,
      responseExcerpt,
    });

    return NextResponse.json({ log });
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : 'Failed to dispatch Coolify deployment.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
