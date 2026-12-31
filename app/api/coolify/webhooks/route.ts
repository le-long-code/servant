import { NextRequest, NextResponse } from 'next/server';
import { verifyBearerRequest } from '../../../../src/lib/auth-server.ts';
import {
  createCoolifyWebhook,
  deleteCoolifyWebhook,
  getOrCreateUser,
  listCoolifyWebhooksAndLogs,
} from '../../../../src/db/queries.ts';
import { resolveAndValidateWebhookUrl } from '../../../../src/lib/webhook-security.ts';

export async function GET(req: NextRequest) {
  const decoded = await verifyBearerRequest(req);
  if (!decoded) {
    return NextResponse.json(
      { error: 'Sign in with Google to manage Coolify deployment webhooks.' },
      { status: 401 }
    );
  }

  try {
    const user = await getOrCreateUser(
      decoded.uid,
      decoded.email ?? '',
      typeof decoded.name === 'string' ? decoded.name : ''
    );
    const data = await listCoolifyWebhooksAndLogs(user.id);
    return NextResponse.json(data);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Failed to load Coolify webhooks.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const decoded = await verifyBearerRequest(req);
  if (!decoded) {
    return NextResponse.json(
      { error: 'Sign in with Google to register Coolify webhooks.' },
      { status: 401 }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const name =
    typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
  const targetUrl =
    typeof body.targetUrl === 'string' ? body.targetUrl.trim() : '';
  const environmentLabel =
    typeof body.environmentLabel === 'string'
      ? body.environmentLabel.trim().slice(0, 40)
      : 'production';
  const authHeaderToken =
    typeof body.authHeaderToken === 'string' && body.authHeaderToken.trim().length > 0
      ? body.authHeaderToken.trim().slice(0, 512)
      : null;

  if (!name) {
    return NextResponse.json(
      { error: 'Webhook name is required.' },
      { status: 400 }
    );
  }

  const urlCheck = await resolveAndValidateWebhookUrl(targetUrl);
  if (!urlCheck.valid || !urlCheck.normalizedUrl) {
    return NextResponse.json(
      { error: urlCheck.error ?? 'Invalid webhook URL.' },
      { status: 400 }
    );
  }

  try {
    const user = await getOrCreateUser(
      decoded.uid,
      decoded.email ?? '',
      typeof decoded.name === 'string' ? decoded.name : ''
    );

    const webhook = await createCoolifyWebhook({
      userId: user.id,
      ownerEmail: user.email,
      name,
      targetUrl: urlCheck.normalizedUrl,
      environmentLabel: environmentLabel || 'production',
      authHeaderToken,
    });

    return NextResponse.json({ webhook }, { status: 201 });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Failed to register webhook.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const decoded = await verifyBearerRequest(req);
  if (!decoded) {
    return NextResponse.json(
      { error: 'Sign in with Google to remove Coolify webhooks.' },
      { status: 401 }
    );
  }

  const idParam = req.nextUrl.searchParams.get('id');
  const webhookId = Number(idParam);
  if (!Number.isInteger(webhookId) || webhookId <= 0) {
    return NextResponse.json(
      { error: 'Valid numeric webhook id is required.' },
      { status: 400 }
    );
  }

  try {
    const user = await getOrCreateUser(
      decoded.uid,
      decoded.email ?? '',
      typeof decoded.name === 'string' ? decoded.name : ''
    );
    const removed = await deleteCoolifyWebhook({
      webhookId,
      userId: user.id,
    });

    if (!removed) {
      return NextResponse.json(
        { error: 'Webhook not found or owned by another team member.' },
        { status: 404 }
      );
    }

    return NextResponse.json({ deletedId: webhookId });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Failed to delete webhook.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
