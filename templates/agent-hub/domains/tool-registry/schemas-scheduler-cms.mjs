import { annotations, strictObjectSchema } from './validation.mjs';

export function buildSchedulerAndCmsToolDefinitions(wsProp) {
  return [
    {
      name: 'scheduler_enqueue',
      description: 'Enqueue a durable delayed or recurring job (webhook or internal_note) with optional idempotencyKey.',
      annotations: annotations(false, false, false, true),
      inputSchema: strictObjectSchema({
        required: ['target'],
        properties: {
          workspace: wsProp,
          idempotencyKey: { type: 'string' },
          kind: { type: 'string', enum: ['webhook', 'internal_note'] },
          target: { type: 'string' },
          payload: { type: 'object' },
          runAt: { type: 'string' },
          intervalSeconds: { type: 'integer', minimum: 10 },
          maxAttempts: { type: 'integer', minimum: 1, maximum: 10 },
        },
      }),
    },
    {
      name: 'scheduler_list',
      description: 'List scheduled jobs in a workspace filtered optionally by status.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        properties: {
          workspace: wsProp,
          status: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      }),
    },
    {
      name: 'scheduler_cancel',
      description: 'Cancel a pending or leased job by ID.',
      annotations: annotations(false, false, true, false),
      inputSchema: strictObjectSchema({
        required: ['jobId'],
        properties: {
          workspace: wsProp,
          jobId: { type: 'string' },
        },
      }),
    },
    {
      name: 'scheduler_tick',
      description: 'Process due scheduled jobs with lease claiming, retries, backoff, and HMAC-signed webhooks.',
      annotations: annotations(false, false, false, true),
      inputSchema: strictObjectSchema({
        properties: {
          maxJobs: { type: 'integer', minimum: 1, maximum: 50 },
        },
      }),
    },
    {
      name: 'cms_project_upsert',
      description: 'Create or update a CMS project within a workspace.',
      annotations: annotations(false, false, true, false),
      inputSchema: strictObjectSchema({
        required: ['slug', 'title'],
        properties: {
          workspace: wsProp,
          slug: { type: 'string' },
          title: { type: 'string' },
          description: { type: 'string' },
          goal: { type: 'string' },
          status: { type: 'string', enum: ['active', 'paused', 'archived'] },
        },
      }),
    },
    {
      name: 'cms_project_list',
      description: 'List CMS projects in a workspace.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        properties: { workspace: wsProp },
      }),
    },
    {
      name: 'cms_task_create',
      description: 'Create a CMS task attached to a project slug.',
      annotations: annotations(false, false, false, false),
      inputSchema: strictObjectSchema({
        required: ['projectSlug', 'title'],
        properties: {
          workspace: wsProp,
          projectSlug: { type: 'string' },
          title: { type: 'string' },
          body: { type: 'string' },
          priority: { type: 'integer', minimum: 0, maximum: 4 },
          artifactPaths: { type: 'array', items: { type: 'string' } },
        },
      }),
    },
    {
      name: 'cms_task_claim',
      description: 'Acquire an exclusive time-bounded lease on a CMS task for an agent.',
      annotations: annotations(false, false, false, false),
      inputSchema: strictObjectSchema({
        required: ['taskId', 'agentId'],
        properties: {
          workspace: wsProp,
          taskId: { type: 'string' },
          agentId: { type: 'string' },
          leaseSeconds: { type: 'integer', minimum: 30, maximum: 3600 },
        },
      }),
    },
    {
      name: 'cms_task_update',
      description: 'Update a CMS task with optimistic locking via expectedVersion.',
      annotations: annotations(false, false, false, false),
      inputSchema: strictObjectSchema({
        required: ['taskId'],
        properties: {
          workspace: wsProp,
          taskId: { type: 'string' },
          expectedVersion: { type: 'integer', minimum: 1 },
          status: { type: 'string', enum: ['todo', 'in_progress', 'blocked', 'review', 'done'] },
          title: { type: 'string' },
          body: { type: 'string' },
          artifactPaths: { type: 'array', items: { type: 'string' } },
          releaseLease: { type: 'boolean' },
        },
      }),
    },
    {
      name: 'cms_task_list',
      description: 'List CMS tasks in a workspace filtered optionally by status.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        properties: {
          workspace: wsProp,
          status: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      }),
    },
    {
      name: 'cms_comment_add',
      description: 'Append a comment to a CMS task.',
      annotations: annotations(false, false, false, false),
      inputSchema: strictObjectSchema({
        required: ['taskId', 'body'],
        properties: {
          workspace: wsProp,
          taskId: { type: 'string' },
          author: { type: 'string' },
          body: { type: 'string' },
        },
      }),
    },
    {
      name: 'cms_approval_request',
      description: 'Submit a human-in-the-loop approval request for a high-impact action.',
      annotations: annotations(false, false, false, false),
      inputSchema: strictObjectSchema({
        required: ['actionKind', 'summary'],
        properties: {
          workspace: wsProp,
          actionKind: { type: 'string' },
          summary: { type: 'string' },
          payload: { type: 'object' },
          requestedBy: { type: 'string' },
        },
      }),
    },
    {
      name: 'cms_approval_resolve',
      description: 'Approve or reject a pending human-in-the-loop approval request.',
      annotations: annotations(false, false, true, false),
      inputSchema: strictObjectSchema({
        required: ['approvalId', 'decision'],
        properties: {
          workspace: wsProp,
          approvalId: { type: 'string' },
          decision: { type: 'string', enum: ['approved', 'rejected'] },
          resolvedBy: { type: 'string' },
          reason: { type: 'string' },
        },
      }),
    },
    {
      name: 'cms_activity_tail',
      description: 'Read recent append-only audit log entries for a workspace.',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        properties: {
          workspace: wsProp,
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      }),
    },
    {
      name: 'cms_workspace_brief',
      description: 'Return a compact workspace context brief (projects, blockers, leases, approvals, memories, files, packs).',
      annotations: annotations(true, false, true, false),
      inputSchema: strictObjectSchema({
        properties: { workspace: wsProp },
      }),
    },
  ];
}
