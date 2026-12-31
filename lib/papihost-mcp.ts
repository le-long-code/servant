/**
 * Server-side client helper for the central PapiHost Agent Hub MCP server.
 *
 * Security invariants:
 * - Strictly server-only (throws if invoked in a browser runtime).
 * - Never embeds or hardcodes Bearer tokens; reads PAPIHOST_MCP_TOKEN from process.env.
 * - Fails closed when unconfigured (PAPIHOST_MCP_TOKEN_UNCONFIGURED).
 * - Enforces HTTPS endpoints (unless allowInsecureHttp is explicitly enabled for local tests).
 * - Redacts tokens from thrown error messages.
 */

export const DEFAULT_PAPIHOST_MCP_URL = 'https://applh.com/mcp';
export const DEFAULT_PROJECT_NAME = 'SERVANT';
export const DEFAULT_TIMEOUT_MS = 10_000;
export const MAX_VFS_BATCH_FILES = 100;
export const MAX_DB_BATCH_STATEMENTS = 250;

export type PapiHostKbCategory =
  | 'security'
  | 'php'
  | 'database'
  | 'deployment'
  | 'mcp'
  | 'frontend'
  | 'testing'
  | 'architecture'
  | 'operations';

export type PapiHostKbSeverity = 'must' | 'should' | 'tip';
export type PapiHostKbTrustLevel = 'verified' | 'community' | 'deprecated' | 'archived' | 'all';
export type PapiHostFeatureArea =
  | 'mcp_tools'
  | 'plugins'
  | 'database'
  | 'vfs'
  | 'domains'
  | 'security'
  | 'performance'
  | 'other';
export type PapiHostFeaturePriority = 'low' | 'medium' | 'high' | 'blocker';

export interface PapiHostMcpClientOptions {
  endpoint?: string;
  token?: string;
  timeoutMs?: number;
  projectName?: string;
  allowInsecureHttp?: boolean;
  fetchImpl?: typeof fetch;
}

export class PapiHostMcpError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly jsonRpcCode?: number;

  constructor(
    message: string,
    options: { code: string; status?: number; jsonRpcCode?: number }
  ) {
    super(message);
    this.name = 'PapiHostMcpError';
    this.code = options.code;
    this.status = options.status;
    this.jsonRpcCode = options.jsonRpcCode;
  }
}

interface JsonRpcEnvelope<T = unknown> {
  jsonrpc?: string;
  id?: string | number | null;
  result?: T;
  error?: {
    code?: number;
    message?: string;
    data?: unknown;
  };
}

interface McpToolCallResult {
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

interface McpResourceReadResult {
  contents?: Array<{ uri?: string; mimeType?: string; text?: string }>;
}

const MEMBER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,47}$/;

function assertServerSide(): void {
  if (typeof window !== 'undefined') {
    throw new PapiHostMcpError(
      'PapiHost MCP client must only be used in server-side code.',
      { code: 'PAPIHOST_MCP_BROWSER_FORBIDDEN' }
    );
  }
}

function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join('[REDACTED]');
}

export function resolvePapiHostConfig(options: PapiHostMcpClientOptions = {}): {
  endpoint: string;
  token: string;
  timeoutMs: number;
  projectName: string;
  fetchImpl: typeof fetch;
} {
  assertServerSide();

  const rawEndpoint = (
    options.endpoint ??
    process.env.PAPIHOST_MCP_URL ??
    DEFAULT_PAPIHOST_MCP_URL
  ).trim();

  let parsed: URL;
  try {
    parsed = new URL(rawEndpoint);
  } catch {
    throw new PapiHostMcpError('Invalid PAPIHOST_MCP_URL endpoint.', {
      code: 'PAPIHOST_MCP_INVALID_URL',
    });
  }

  const allowedProtocol =
    parsed.protocol === 'https:' || (options.allowInsecureHttp === true && parsed.protocol === 'http:');
  if (!allowedProtocol || parsed.username || parsed.password || parsed.hash) {
    throw new PapiHostMcpError(
      'PAPIHOST_MCP_URL must be an HTTPS URL without embedded credentials or fragments.',
      { code: 'PAPIHOST_MCP_INVALID_URL' }
    );
  }

  const token = (options.token ?? process.env.PAPIHOST_MCP_TOKEN ?? '').trim();
  if (!token) {
    throw new PapiHostMcpError(
      'PAPIHOST_MCP_TOKEN is not configured on the server.',
      { code: 'PAPIHOST_MCP_TOKEN_UNCONFIGURED', status: 503 }
    );
  }

  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, 60_000)
      : DEFAULT_TIMEOUT_MS;

  const projectName = (options.projectName ?? DEFAULT_PROJECT_NAME).trim() || DEFAULT_PROJECT_NAME;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new PapiHostMcpError('Fetch API is unavailable in this runtime.', {
      code: 'PAPIHOST_MCP_FETCH_UNAVAILABLE',
    });
  }

  return {
    endpoint: parsed.toString(),
    token,
    timeoutMs,
    projectName,
    fetchImpl,
  };
}

export function assertValidMemberId(memberId: string): string {
  const trimmed = memberId.trim();
  if (!MEMBER_ID_PATTERN.test(trimmed)) {
    throw new PapiHostMcpError(
      'Member ID must be 2-48 lowercase letters, digits, underscores, or hyphens (starting with a letter or digit).',
      { code: 'PAPIHOST_MCP_INVALID_MEMBER_ID' }
    );
  }
  return trimmed;
}

async function sendRpc<TResult>(
  method: string,
  params: Record<string, unknown>,
  options: PapiHostMcpClientOptions = {}
): Promise<TResult> {
  const cfg = resolvePapiHostConfig(options);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);

  try {
    const response = await cfg.fetchImpl(cfg.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params,
      }),
      cache: 'no-store',
      signal: controller.signal,
    });

    if (!response.ok) {
      let detail = `PapiHost MCP HTTP ${response.status}`;
      try {
        const bodyText = (await response.text()).slice(0, 300);
        if (bodyText) detail = `${detail}: ${bodyText}`;
      } catch {
        // Ignore body read failures on error responses.
      }
      throw new PapiHostMcpError(redactSecret(detail, cfg.token), {
        code: 'PAPIHOST_MCP_HTTP_ERROR',
        status: response.status,
      });
    }

    const envelope = (await response.json()) as JsonRpcEnvelope<TResult>;
    if (envelope.error) {
      throw new PapiHostMcpError(
        redactSecret(envelope.error.message ?? 'PapiHost MCP JSON-RPC error', cfg.token),
        {
          code: 'PAPIHOST_MCP_RPC_ERROR',
          jsonRpcCode: envelope.error.code,
        }
      );
    }

    if (envelope.result === undefined) {
      throw new PapiHostMcpError('PapiHost MCP response missing result field.', {
        code: 'PAPIHOST_MCP_EMPTY_RESULT',
      });
    }

    return envelope.result;
  } catch (err) {
    if (err instanceof PapiHostMcpError) throw err;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new PapiHostMcpError(`PapiHost MCP request timed out after ${cfg.timeoutMs}ms.`, {
        code: 'PAPIHOST_MCP_TIMEOUT',
      });
    }
    const message = err instanceof Error ? err.message : 'Unknown PapiHost MCP error';
    throw new PapiHostMcpError(redactSecret(message, cfg.token), {
      code: 'PAPIHOST_MCP_NETWORK_ERROR',
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function callPapiHostTool<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown> = {},
  options: PapiHostMcpClientOptions = {}
): Promise<T> {
  const result = await sendRpc<McpToolCallResult>('tools/call', { name, arguments: args }, options);
  const textPayload = result.content?.[0]?.text;

  if (result.isError) {
    const cfgToken = (options.token ?? process.env.PAPIHOST_MCP_TOKEN ?? '').trim();
    const rawMsg = textPayload ?? `Tool "${name}" returned an error.`;
    throw new PapiHostMcpError(redactSecret(rawMsg, cfgToken), {
      code: 'PAPIHOST_MCP_TOOL_ERROR',
    });
  }

  if (result.structuredContent !== undefined) {
    return result.structuredContent as T;
  }

  if (typeof textPayload === 'string' && textPayload.trim().length > 0) {
    return JSON.parse(textPayload) as T;
  }

  return {} as T;
}

export async function readOnboardingStandards<T = Record<string, unknown>>(
  options: PapiHostMcpClientOptions = {}
): Promise<T> {
  const result = await sendRpc<McpResourceReadResult>(
    'resources/read',
    { uri: 'papihost://standards/onboarding' },
    options
  );
  const text = result.contents?.[0]?.text;
  if (!text) {
    throw new PapiHostMcpError('Onboarding resource returned empty content.', {
      code: 'PAPIHOST_MCP_EMPTY_RESOURCE',
    });
  }
  return JSON.parse(text) as T;
}

export async function searchKb(
  params: {
    query?: string;
    category?: PapiHostKbCategory;
    tag?: string;
    severity?: PapiHostKbSeverity;
    trust_level?: PapiHostKbTrustLevel;
    include_community?: boolean;
    onboarding_only?: boolean;
    updated_since?: string;
    sort_by?: 'relevance' | 'updated_at' | 'adoption';
    compact?: boolean;
    limit?: number;
    offset?: number;
  } = {},
  options: PapiHostMcpClientOptions = {}
) {
  return callPapiHostTool('papihost_kb_search', params, options);
}

export async function publishKbStandard(
  params: {
    slug?: string;
    title: string;
    category?: PapiHostKbCategory;
    tags?: string[];
    severity?: PapiHostKbSeverity;
    summary: string;
    content_markdown: string;
    examples_markdown?: string;
    anti_patterns_markdown?: string;
    author_project?: string;
    supersedes_slug?: string;
    min_server_version?: string;
    max_server_version?: string;
    visibility?: 'global' | 'member_only';
    trust_level?: 'community' | 'verified';
    expected_version?: number;
    change_note?: string;
    dry_run?: boolean;
  },
  options: PapiHostMcpClientOptions = {}
) {
  const projectName = options.projectName ?? DEFAULT_PROJECT_NAME;
  return callPapiHostTool(
    'papihost_kb_publish',
    {
      ...params,
      author_project: params.author_project ?? projectName,
      dry_run: params.dry_run ?? true,
    },
    options
  );
}

export async function endorseKbStandard(
  params: {
    slug: string;
    kind?: 'adopted' | 'helpful';
    project_name?: string;
    note?: string;
    dry_run?: boolean;
  },
  options: PapiHostMcpClientOptions = {}
) {
  const projectName = options.projectName ?? DEFAULT_PROJECT_NAME;
  return callPapiHostTool(
    'papihost_kb_endorse',
    {
      ...params,
      kind: params.kind ?? 'adopted',
      project_name: params.project_name ?? projectName,
    },
    options
  );
}

export async function searchFeatureRequests(
  params: {
    query?: string;
    status?:
      | 'open'
      | 'all'
      | 'submitted'
      | 'triaged'
      | 'planned'
      | 'in_progress'
      | 'shipped'
      | 'declined'
      | 'duplicate';
    target_area?: PapiHostFeatureArea;
    priority?: PapiHostFeaturePriority;
    updated_since?: string;
    sort_by?: 'status' | 'updated_at' | 'votes';
    compact?: boolean;
    limit?: number;
    offset?: number;
  } = {},
  options: PapiHostMcpClientOptions = {}
) {
  return callPapiHostTool('papihost_features_search', params, options);
}

export async function requestFeature(
  params: {
    title: string;
    problem_statement: string;
    proposed_solution?: string;
    target_area?: PapiHostFeatureArea;
    priority?: PapiHostFeaturePriority;
    use_case_project?: string;
    workaround_standard_slug?: string;
    dry_run?: boolean;
  },
  options: PapiHostMcpClientOptions = {}
) {
  const projectName = options.projectName ?? DEFAULT_PROJECT_NAME;
  return callPapiHostTool(
    'papihost_features_request',
    {
      ...params,
      use_case_project: params.use_case_project ?? projectName,
      dry_run: params.dry_run ?? true,
    },
    options
  );
}

export async function validatePhpPlugin(
  params: {
    manifest?: Record<string, unknown>;
    manifest_json?: string;
    php_code?: string;
  },
  options: PapiHostMcpClientOptions = {}
) {
  return callPapiHostTool('papihost_plugins_validate', params, options);
}

export async function writeWorkspaceVfsBatch(
  params: {
    member_id: string;
    files: Array<{
      path: string;
      content: string;
      encoding?: 'utf-8' | 'base64';
      if_match?: string;
      overwrite?: boolean;
      ttl_seconds?: number;
    }>;
    overwrite?: boolean;
    ttl_seconds?: number;
    dry_run?: boolean;
  },
  options: PapiHostMcpClientOptions = {}
) {
  const memberId = assertValidMemberId(params.member_id);
  if (params.files.length === 0 || params.files.length > MAX_VFS_BATCH_FILES) {
    throw new PapiHostMcpError(
      `VFS batch write accepts between 1 and ${MAX_VFS_BATCH_FILES} files.`,
      { code: 'PAPIHOST_MCP_INVALID_BATCH_SIZE' }
    );
  }
  return callPapiHostTool(
    'papihost_workspace_vfs_write_batch',
    {
      ...params,
      member_id: memberId,
      dry_run: params.dry_run ?? true,
    },
    options
  );
}

export async function presignWorkspaceVfsDownload(
  params: {
    member_id: string;
    path: string;
    expires_in_seconds?: number;
  },
  options: PapiHostMcpClientOptions = {}
) {
  const memberId = assertValidMemberId(params.member_id);
  return callPapiHostTool(
    'papihost_workspace_vfs_presign_download',
    {
      ...params,
      member_id: memberId,
    },
    options
  );
}

export async function runWorkspaceDbBatch(
  params: {
    member_id: string;
    db_name: string;
    statements: Array<{ sql: string; params?: unknown[] }>;
    auto_create?: boolean;
    read_only?: boolean;
    dry_run?: boolean;
  },
  options: PapiHostMcpClientOptions = {}
) {
  const memberId = assertValidMemberId(params.member_id);
  if (params.statements.length === 0 || params.statements.length > MAX_DB_BATCH_STATEMENTS) {
    throw new PapiHostMcpError(
      `SQLite batch accepts between 1 and ${MAX_DB_BATCH_STATEMENTS} statements.`,
      { code: 'PAPIHOST_MCP_INVALID_BATCH_SIZE' }
    );
  }
  return callPapiHostTool(
    'papihost_workspace_db_batch',
    {
      ...params,
      member_id: memberId,
      dry_run: params.dry_run ?? true,
    },
    options
  );
}

export async function incrWorkspaceKv(
  params: {
    member_id: string;
    key: string;
    delta?: number;
    ttl_seconds?: number;
    ttl_mode?: 'fixed' | 'sliding';
    dry_run?: boolean;
  },
  options: PapiHostMcpClientOptions = {}
) {
  const memberId = assertValidMemberId(params.member_id);
  return callPapiHostTool(
    'papihost_workspace_kv_incr',
    {
      ...params,
      member_id: memberId,
    },
    options
  );
}

export async function sendWorkspaceWebhook(
  params: {
    member_id: string;
    url: string;
    method?: 'POST' | 'PUT' | 'PATCH' | 'GET';
    payload: Record<string, unknown>;
    headers?: Record<string, string>;
    signing_secret?: string;
    dry_run?: boolean;
  },
  options: PapiHostMcpClientOptions = {}
) {
  const memberId = assertValidMemberId(params.member_id);
  return callPapiHostTool(
    'papihost_workspace_webhook_send',
    {
      ...params,
      member_id: memberId,
      dry_run: params.dry_run ?? true,
    },
    options
  );
}
