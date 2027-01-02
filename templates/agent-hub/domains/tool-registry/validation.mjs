import crypto from 'node:crypto';

export function canonicalizeValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalizeValue(value[key]);
    }
    return out;
  }
  return value;
}

export function computeToolsSchemaHash(toolDefs) {
  const canonical = toolDefs
    .map((t) => ({ name: t.name, inputSchema: canonicalizeValue(t.inputSchema || {}) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return crypto.createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

export function annotations(
  readOnlyHint,
  destructiveHint = false,
  idempotentHint = readOnlyHint,
  openWorldHint = false
) {
  return { readOnlyHint, destructiveHint, idempotentHint, openWorldHint };
}

export function strictObjectSchema({ properties = {}, required = undefined } = {}) {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties,
  };
  if (Array.isArray(required) && required.length > 0) {
    schema.required = required;
  }
  return schema;
}

/**
 * Strictly validate MCP tool arguments against the tool's JSON Schema:
 * rejects non-object args, unknown keys (additionalProperties: false),
 * missing required keys, and nested object keys inside array items.
 */
export function validateToolArgs(tool, rawArgs) {
  if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
    return {
      ok: false,
      rpcError: {
        code: -32602,
        message: `Tool arguments for "${tool.name}" must be a JSON object`,
        data: { code: 'VALIDATION_ERROR', tool: tool.name },
      },
    };
  }
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const schema = tool.inputSchema || {};
  const props = schema.properties || {};
  const allowedKeys = Object.keys(props);
  const allowedSet = new Set(allowedKeys);

  if (schema.additionalProperties === false) {
    const unexpectedKeys = Object.keys(args).filter((k) => !allowedSet.has(k));
    if (unexpectedKeys.length > 0) {
      return {
        ok: false,
        rpcError: {
          code: -32602,
          message: `Unknown argument(s) for tool "${tool.name}": ${unexpectedKeys.join(', ')}`,
          data: {
            code: 'VALIDATION_ERROR',
            tool: tool.name,
            unexpected_keys: unexpectedKeys,
            allowed_keys: allowedKeys,
          },
        },
      };
    }
  }

  const required = Array.isArray(schema.required) ? schema.required : [];
  const missingKeys = required.filter((k) => args[k] === undefined || args[k] === null);
  if (missingKeys.length > 0) {
    return {
      ok: false,
      rpcError: {
        code: -32602,
        message: `Missing required argument(s) for tool "${tool.name}": ${missingKeys.join(', ')}`,
        data: {
          code: 'VALIDATION_ERROR',
          tool: tool.name,
          missing_keys: missingKeys,
          allowed_keys: allowedKeys,
        },
      },
    };
  }

  // Validate nested object schemas on array properties (e.g. vfs_presign_upload_batch.items[]).
  for (const [key, propSchema] of Object.entries(props)) {
    const val = args[key];
    if (val === undefined || propSchema?.type !== 'array' || !Array.isArray(val)) {
      continue;
    }
    const itemSchema = propSchema.items;
    if (itemSchema?.type !== 'object' || itemSchema.additionalProperties !== false) {
      continue;
    }
    const itemAllowedKeys = Object.keys(itemSchema.properties || {});
    const itemAllowedSet = new Set(itemAllowedKeys);
    const itemRequired = Array.isArray(itemSchema.required) ? itemSchema.required : [];
    for (let i = 0; i < val.length; i += 1) {
      const entry = val[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return {
          ok: false,
          rpcError: {
            code: -32602,
            message: `Invalid item at ${key}[${i}] for tool "${tool.name}": expected object`,
            data: { code: 'VALIDATION_ERROR', tool: tool.name, field: `${key}[${i}]` },
          },
        };
      }
      const badKeys = Object.keys(entry).filter((k) => !itemAllowedSet.has(k));
      if (badKeys.length > 0) {
        return {
          ok: false,
          rpcError: {
            code: -32602,
            message: `Unknown key(s) in ${key}[${i}] for tool "${tool.name}": ${badKeys.join(', ')}`,
            data: {
              code: 'VALIDATION_ERROR',
              tool: tool.name,
              field: `${key}[${i}]`,
              unexpected_keys: badKeys,
              allowed_keys: itemAllowedKeys,
            },
          },
        };
      }
      const missingItemKeys = itemRequired.filter((k) => entry[k] === undefined || entry[k] === null);
      if (missingItemKeys.length > 0) {
        return {
          ok: false,
          rpcError: {
            code: -32602,
            message: `Missing required key(s) in ${key}[${i}] for tool "${tool.name}": ${missingItemKeys.join(', ')}`,
            data: {
              code: 'VALIDATION_ERROR',
              tool: tool.name,
              field: `${key}[${i}]`,
              missing_keys: missingItemKeys,
              allowed_keys: itemAllowedKeys,
            },
          },
        };
      }
    }
  }

  return { ok: true, args };
}
