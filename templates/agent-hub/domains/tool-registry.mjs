import { StoreError, VfsError } from './errors.mjs';
import { ZipSecurityError } from '../zip-vfs.mjs';
import { createCoreAndVfsHandlers } from './tool-registry/handlers-core-vfs.mjs';
import { createSchedulerAndCmsHandlers } from './tool-registry/handlers-scheduler-cms.mjs';
import { buildCoreAndVfsToolDefinitions } from './tool-registry/schemas-core-vfs.mjs';
import { buildSchedulerAndCmsToolDefinitions } from './tool-registry/schemas-scheduler-cms.mjs';
import {
  canonicalizeValue,
  computeToolsSchemaHash,
  validateToolArgs,
} from './tool-registry/validation.mjs';

export { canonicalizeValue, computeToolsSchemaHash, validateToolArgs };

export function buildToolDefinitions() {
  const wsProp = { type: 'string', description: 'Workspace identifier (default: "default").' };
  return [
    ...buildCoreAndVfsToolDefinitions(wsProp),
    ...buildSchedulerAndCmsToolDefinitions(wsProp),
  ];
}

function formatToolResult(data, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
    isError,
  };
}

export function createToolExecutor({
  tools,
  toolMap,
  toolsSchemaHash,
  serverName,
  serverVersion,
  protocolVersion,
  backendInfo,
  stateStore,
  vfsStore,
  publicBaseUrl,
  webhookAllowedHosts,
  dnsLookup,
  jobExecutor,
  buildPresignUploadDescriptor,
  getStatusPayload,
}) {
  const handlers = {
    ...createCoreAndVfsHandlers({
      tools,
      toolsSchemaHash,
      serverName,
      serverVersion,
      protocolVersion,
      stateStore,
      vfsStore,
      publicBaseUrl,
      buildPresignUploadDescriptor,
      getStatusPayload,
    }),
    ...createSchedulerAndCmsHandlers({
      backendInfo,
      stateStore,
      webhookAllowedHosts,
      dnsLookup,
      jobExecutor,
    }),
  };

  return async function callTool(name, rawArgs, auth) {
    const tool = toolMap.get(name);
    if (!tool) {
      return { rpcError: { code: -32602, message: `Unknown tool: ${name}`, data: { code: 'INVALID_PARAMS' } } };
    }
    const rawObj = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
    const requiresWrite = !tool.annotations.readOnlyHint || (name === 'vfs_export_zip' && Boolean(rawObj.saveAs));
    if (auth.readOnly && requiresWrite) {
      return {
        rpcError: {
          code: -32004,
          message: `Read-only token cannot invoke mutating tool: ${name}`,
          data: { code: 'READ_ONLY_TOKEN', tool: name },
        },
      };
    }
    const validation = validateToolArgs(tool, rawArgs);
    if (!validation.ok) {
      return { rpcError: validation.rpcError };
    }
    const a = validation.args;

    const handler = handlers[name];
    if (!handler) {
      return { rpcError: { code: -32602, message: `Unknown tool: ${name}` } };
    }
    const actor = `${auth.role}:${auth.rotationSlot}`;

    try {
      const out = await handler(a, auth, actor);
      if (out && typeof out === 'object' && out.__isError === true) {
        return { result: formatToolResult(out.payload, true) };
      }
      return { result: formatToolResult(out) };
    } catch (err) {
      if (err instanceof StoreError || err instanceof VfsError || err instanceof ZipSecurityError) {
        return {
          result: formatToolResult(
            {
              error: {
                code: err.code || 'TOOL_ERROR',
                message: err.message,
                status: err.status || 400,
              },
            },
            true
          ),
        };
      }
      return {
        result: formatToolResult(
          {
            error: {
              code: 'INTERNAL_ERROR',
              message: err?.message || 'Unexpected internal error',
              status: 500,
            },
          },
          true
        ),
      };
    }
  };
}
