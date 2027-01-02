import { assertSafeWebhookTarget } from '../http-ssrf.mjs';
import { normalizeWorkspace } from '../../vfs-store.mjs';

function formatProjectRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspace: row.workspace,
    slug: row.slug,
    title: row.title,
    description: row.description,
    goal: row.goal,
    status: row.status,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function formatApprovalRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspace: row.workspace,
    actionKind: row.action_kind,
    summary: row.summary,
    status: row.status,
    requestedBy: row.requested_by,
    resolvedBy: row.resolved_by,
    resolutionReason: row.resolution_reason,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

export function createSchedulerAndCmsHandlers({
  backendInfo,
  stateStore,
  webhookAllowedHosts,
  dnsLookup,
  jobExecutor,
}) {
  return {
    scheduler_enqueue: async (a, _auth, actor) => {
      const ws = normalizeWorkspace(a.workspace);
      const kind = a.kind || 'webhook';
      const target = kind === 'webhook'
        ? await assertSafeWebhookTarget(a.target, { allowedHosts: webhookAllowedHosts, dnsLookup })
        : String(a.target || '');
      return stateStore.enqueueJob({
        workspace: ws,
        idempotencyKey: a.idempotencyKey || null,
        kind,
        target,
        payload: a.payload || {},
        runAt: a.runAt || null,
        intervalSeconds: a.intervalSeconds || null,
        maxAttempts: a.maxAttempts ?? 3,
        actor,
      });
    },

    scheduler_list: (a) => {
      const ws = normalizeWorkspace(a.workspace);
      const jobs = stateStore.listJobs(ws, a.status || null, a.limit ?? 50);
      return { workspace: ws, count: jobs.length, jobs };
    },

    scheduler_cancel: (a, _auth, actor) => {
      const ws = normalizeWorkspace(a.workspace);
      const cancelled = stateStore.cancelJob(ws, a.jobId, actor);
      return { workspace: ws, jobId: a.jobId, cancelled };
    },

    scheduler_tick: (a) =>
      stateStore.tickDueJobs({
        maxJobs: a.maxJobs ?? 10,
        executor: jobExecutor,
      }),

    cms_project_upsert: (a, _auth, actor) => {
      const ws = normalizeWorkspace(a.workspace);
      const proj = stateStore.upsertProject({
        workspace: ws,
        slug: a.slug,
        title: a.title,
        description: a.description || '',
        goal: a.goal || '',
        status: a.status || 'active',
        actor,
      });
      return formatProjectRow(proj);
    },

    cms_project_list: (a) => {
      const ws = normalizeWorkspace(a.workspace);
      const projects = stateStore.listProjects(ws).map(formatProjectRow);
      return { workspace: ws, count: projects.length, projects };
    },

    cms_task_create: (a, _auth, actor) => {
      const ws = normalizeWorkspace(a.workspace);
      return stateStore.createTask({
        workspace: ws,
        projectSlug: a.projectSlug,
        title: a.title,
        body: a.body || '',
        priority: a.priority ?? 2,
        artifactPaths: a.artifactPaths || [],
        actor,
      });
    },

    cms_task_claim: (a) => {
      const ws = normalizeWorkspace(a.workspace);
      return stateStore.claimTask({
        workspace: ws,
        taskId: a.taskId,
        agentId: a.agentId,
        leaseSeconds: a.leaseSeconds ?? 300,
      });
    },

    cms_task_update: (a, _auth, actor) => {
      const ws = normalizeWorkspace(a.workspace);
      return stateStore.updateTask({
        workspace: ws,
        taskId: a.taskId,
        expectedVersion: a.expectedVersion,
        status: a.status,
        title: a.title,
        body: a.body,
        artifactPaths: a.artifactPaths,
        releaseLease: Boolean(a.releaseLease),
        actor,
      });
    },

    cms_task_list: (a) => {
      const ws = normalizeWorkspace(a.workspace);
      const tasks = stateStore.listTasks(ws, a.status || null, a.limit ?? 50);
      return { workspace: ws, count: tasks.length, tasks };
    },

    cms_comment_add: (a, _auth, actor) => {
      const ws = normalizeWorkspace(a.workspace);
      return stateStore.addComment({
        workspace: ws,
        taskId: a.taskId,
        author: a.author || actor,
        body: a.body,
      });
    },

    cms_approval_request: (a, _auth, actor) => {
      const ws = normalizeWorkspace(a.workspace);
      return stateStore.requestApproval({
        workspace: ws,
        actionKind: a.actionKind,
        summary: a.summary,
        payload: a.payload || {},
        requestedBy: a.requestedBy || actor,
      });
    },

    cms_approval_resolve: (a, _auth, actor) => {
      const ws = normalizeWorkspace(a.workspace);
      const resolved = stateStore.resolveApproval({
        workspace: ws,
        approvalId: a.approvalId,
        decision: a.decision,
        resolvedBy: a.resolvedBy || actor,
        reason: a.reason || '',
      });
      return formatApprovalRow(resolved);
    },

    cms_activity_tail: (a) => {
      const ws = normalizeWorkspace(a.workspace);
      const entries = stateStore.listActivity(ws, a.limit ?? 30);
      return { workspace: ws, count: entries.length, entries };
    },

    cms_workspace_brief: (a) => {
      const ws = normalizeWorkspace(a.workspace);
      const brief = stateStore.getWorkspaceBrief(ws);
      brief.storageBackend = backendInfo.backend;
      return brief;
    },
  };
}
