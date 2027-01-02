/**
 * Pure, dependency-free PostgreSQL full-CRUD & benchmark handler core for SERVANT.
 * Accepts an injected dbPools map: { readonly, operator, 'pg-admin' } where each
 * pool implements: query(sql, params) -> { rows, rowCount } and optional withTx(fn).
 */

export const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
export const ROLE_RANK = Object.freeze({ readonly: 0, operator: 1, 'pg-admin': 2 });

export const PROTECTED_DBS = new Set(['postgres', 'template0', 'template1']);
export const PROTECTED_SCHEMAS = new Set(['pg_catalog', 'information_schema', 'pg_toast']);
export const PROTECTED_ROLES = new Set(['postgres', 'servant_ro', 'servant_rw', 'servant_admin']);

const ALLOWED_COL_TYPES = new Set([
  'BIGINT',
  'BIGSERIAL',
  'INTEGER',
  'SERIAL',
  'SMALLINT',
  'TEXT',
  'BOOLEAN',
  'TIMESTAMPTZ',
  'TIMESTAMP',
  'DATE',
  'JSONB',
  'JSON',
  'UUID',
  'NUMERIC',
  'DOUBLE PRECISION',
  'BYTEA',
]);

const ALLOWED_PRIVILEGES = new Set([
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'USAGE',
  'CREATE',
  'ALL PRIVILEGES',
]);

const DSN_RE = /postgres(ql)?:\/\/[^\s'"]+/gi;
const READONLY_SQL_KEYWORDS = new Set(['SELECT', 'WITH', 'VALUES', 'TABLE', 'SHOW', 'EXPLAIN']);
const DDL_SQL_KEYWORDS = new Set(['CREATE', 'ALTER', 'DROP', 'ANALYZE', 'REINDEX', 'COMMENT', 'VACUUM', 'CLUSTER']);
const MUTATING_CTE_RE = /\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COPY|CALL|DO|SET|RESET|LOCK|EXECUTE|PREPARE|DEALLOCATE|INTO)\b/i;
const ROW_LOCK_RE = /\b(?:FOR\s+(?:NO\s+KEY\s+UPDATE|UPDATE|KEY\s+SHARE|SHARE)|LOCK\s+IN\s+SHARE\s+MODE)\b/i;
const DOLLAR_TAG_RE = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/;

function isIdentChar(ch) {
  return Boolean(ch) && /[A-Za-z0-9_$]/.test(ch);
}

/**
 * Strip PostgreSQL comments (nested /* ... *\/ and -- ...\n) and neutralize string
 * literals ('...', E'...', $tag$...$tag$) and double-quoted identifiers ("...").
 * Throws PgPluginError on null bytes or unterminated comments/literals.
 */
export function stripSqlCommentsAndLiterals(rawSql) {
  if (rawSql.includes('\0')) {
    throw new PgPluginError(400, 'INVALID_SQL', 'sql must not contain null bytes');
  }
  const len = rawSql.length;
  let i = 0;
  let out = '';

  while (i < len) {
    const ch = rawSql[i];
    const next = i + 1 < len ? rawSql[i + 1] : '';

    // Line comment: -- ...\n
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < len && rawSql[i] !== '\n') {
        i += 1;
      }
      out += '\n';
      continue;
    }

    // Block comment (supports PostgreSQL nested /* ... */)
    if (ch === '/' && next === '*') {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (rawSql[i] === '/' && i + 1 < len && rawSql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (rawSql[i] === '*' && i + 1 < len && rawSql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      if (depth !== 0) {
        throw new PgPluginError(400, 'INVALID_SQL', 'Unterminated SQL block comment');
      }
      out += ' ';
      continue;
    }

    // Single-quoted string literal ('...' or E'...')
    if (ch === "'") {
      const prev = i > 0 ? rawSql[i - 1] : '';
      const prevPrev = i > 1 ? rawSql[i - 2] : '';
      const isEscapeString = (prev === 'E' || prev === 'e') && !isIdentChar(prevPrev);
      i += 1;
      let closed = false;
      while (i < len) {
        if (isEscapeString && rawSql[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (rawSql[i] === "'") {
          if (i + 1 < len && rawSql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw new PgPluginError(400, 'INVALID_SQL', 'Unterminated SQL string literal');
      }
      out += " ' ' ";
      continue;
    }

    // Double-quoted identifier ("...")
    if (ch === '"') {
      i += 1;
      let closed = false;
      while (i < len) {
        if (rawSql[i] === '"') {
          if (i + 1 < len && rawSql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw new PgPluginError(400, 'INVALID_SQL', 'Unterminated SQL quoted identifier');
      }
      out += ' "id" ';
      continue;
    }

    // Dollar-quoted string ($tag$...$tag$)
    if (ch === '$') {
      const tagMatch = DOLLAR_TAG_RE.exec(rawSql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const closeIdx = rawSql.indexOf(tag, i + tag.length);
        if (closeIdx === -1) {
          throw new PgPluginError(400, 'INVALID_SQL', 'Unterminated SQL dollar-quoted literal');
        }
        i = closeIdx + tag.length;
        out += " ' ' ";
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

export function validateSqlStatement(rawSql, { readOnly = false } = {}) {
  const sql = String(rawSql ?? '').trim();
  if (!sql || sql.length > 4000) {
    throw new PgPluginError(400, 'INVALID_SQL', 'sql must be 1..4000 characters');
  }
  let stripped = stripSqlCommentsAndLiterals(sql).trim();
  if (!stripped) {
    throw new PgPluginError(400, 'INVALID_SQL', 'sql must contain an executable statement');
  }
  // Allow at most one trailing semicolon; reject any other semicolon (stacked queries).
  if (stripped.endsWith(';')) {
    stripped = stripped.slice(0, -1).trim();
  }
  if (!stripped) {
    throw new PgPluginError(400, 'INVALID_SQL', 'sql must contain an executable statement');
  }
  if (stripped.includes(';')) {
    throw new PgPluginError(400, 'STACKED_QUERY_FORBIDDEN', 'Multiple or stacked SQL statements are not allowed');
  }

  const words = stripped.match(/^[A-Za-z_]+(?:\s+[A-Za-z_]+)?/);
  const tokens = (words ? words[0] : '').toUpperCase().split(/\s+/).filter(Boolean);
  const first = tokens[0] || '';
  const second = tokens[1] || '';

  if (READONLY_SQL_KEYWORDS.has(first)) {
    if (first === 'WITH' && MUTATING_CTE_RE.test(stripped)) {
      throw new PgPluginError(400, 'WRITABLE_CTE_FORBIDDEN', 'Writable or mutating WITH CTE statements are not allowed on /sql');
    }
    if ((first === 'SELECT' || first === 'VALUES') && /\bINTO\b/i.test(stripped)) {
      throw new PgPluginError(400, 'WRITE_SQL_FORBIDDEN', 'SELECT ... INTO is not allowed on /sql');
    }
    if (first === 'EXPLAIN' && MUTATING_CTE_RE.test(stripped)) {
      throw new PgPluginError(400, 'WRITE_SQL_FORBIDDEN', 'EXPLAIN wrapping a mutating or DDL statement is not allowed on /sql');
    }
    if (ROW_LOCK_RE.test(stripped)) {
      throw new PgPluginError(
        400,
        readOnly ? 'READ_ONLY_SQL_VIOLATION' : 'WRITE_SQL_FORBIDDEN',
        'Row-locking clauses (FOR UPDATE/SHARE) are not allowed on /sql'
      );
    }
    return { sql, kind: 'readonly', readOnly: Boolean(readOnly) };
  }

  if (DDL_SQL_KEYWORDS.has(first)) {
    if (first === 'ALTER' && second === 'SYSTEM') {
      throw new PgPluginError(400, 'SQL_NOT_ALLOWED', 'ALTER SYSTEM is not allowed via /sql');
    }
    if (readOnly) {
      throw new PgPluginError(400, 'READ_ONLY_SQL_VIOLATION', `DDL statement "${first}" is not allowed in read-only mode`);
    }
    return { sql, kind: 'ddl', readOnly: false };
  }

  throw new PgPluginError(
    400,
    'SQL_NOT_ALLOWED',
    `Statement "${first || 'unknown'}" is not allowed on /sql (use dedicated parameterized routes for row DML, roles, and grants)`
  );
}

export class PgPluginError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'PgPluginError';
    this.status = status;
    this.code = code;
  }
}

export function assertIdent(raw, label = 'identifier') {
  const val = String(raw || '').trim();
  if (!IDENT_RE.test(val)) {
    throw new PgPluginError(400, 'INVALID_IDENTIFIER', `Invalid ${label}: must match ^[a-zA-Z_][a-zA-Z0-9_]{0,62}$`);
  }
  return val;
}

export function qIdent(raw, label = 'identifier') {
  return `"${assertIdent(raw, label)}"`;
}

export function qTable(schemaRaw, tableRaw) {
  const schema = assertIdent(schemaRaw || 'public', 'schema');
  const table = assertIdent(tableRaw, 'table');
  if (PROTECTED_SCHEMAS.has(schema.toLowerCase())) {
    throw new PgPluginError(403, 'PROTECTED_SCHEMA', `Cannot modify protected schema: ${schema}`);
  }
  return `${qIdent(schema, 'schema')}.${qIdent(table, 'table')}`;
}

export function redactSecrets(input) {
  const text = String(input ?? '');
  return text.replace(DSN_RE, 'postgres://[REDACTED]');
}

export function assertRole(callerRole, minRole) {
  const callerRank = ROLE_RANK[callerRole] ?? -1;
  const minRank = ROLE_RANK[minRole] ?? 99;
  if (callerRank < minRank) {
    throw new PgPluginError(403, 'INSUFFICIENT_ROLE', `Role "${callerRole || 'unknown'}" requires "${minRole}"`);
  }
}

export function assertConfirm(providedConfirm, expectedTarget) {
  if (typeof providedConfirm !== 'string' || providedConfirm !== expectedTarget) {
    throw new PgPluginError(
      400,
      'CONFIRMATION_MISMATCH',
      `Destructive operation requires confirm="${expectedTarget}"`
    );
  }
}

function getPool(pools, role) {
  const pool = pools?.[role];
  if (!pool || typeof pool.query !== 'function') {
    throw new PgPluginError(
      503,
      'POSTGRES_UNCONFIGURED',
      `PostgreSQL pool for role "${role}" is not configured (set DATABASE_URL_${role === 'readonly' ? 'RO' : role === 'operator' ? 'RW' : 'ADMIN'})`
    );
  }
  return pool;
}

async function runInTx(pool, fn) {
  if (typeof pool.withTx === 'function') {
    return pool.withTx(fn);
  }
  await pool.query('BEGIN', []);
  try {
    const out = await fn(pool);
    await pool.query('COMMIT', []);
    return out;
  } catch (err) {
    await pool.query('ROLLBACK', []);
    throw err;
  }
}

function matchPath(pattern, actualPath) {
  const pParts = pattern.split('/').filter(Boolean);
  const aParts = String(actualPath || '/').split('/').filter(Boolean);
  if (pParts.length !== aParts.length) {
    return null;
  }
  const params = {};
  for (let i = 0; i < pParts.length; i += 1) {
    if (pParts[i].startsWith(':')) {
      params[pParts[i].slice(1)] = decodeURIComponent(aParts[i]);
    } else if (pParts[i] !== aParts[i]) {
      return null;
    }
  }
  return params;
}

function validateColumnType(rawType) {
  const upper = String(rawType || '').trim().toUpperCase();
  if (!ALLOWED_COL_TYPES.has(upper)) {
    throw new PgPluginError(400, 'INVALID_COLUMN_TYPE', `Unsupported column type: ${rawType}`);
  }
  return upper;
}

function validatePrivileges(privs) {
  if (!Array.isArray(privs) || privs.length === 0) {
    throw new PgPluginError(400, 'INVALID_PRIVILEGES', 'privileges must be a non-empty array');
  }
  return privs.map((p) => {
    const upper = String(p || '').trim().toUpperCase();
    if (!ALLOWED_PRIVILEGES.has(upper)) {
      throw new PgPluginError(400, 'INVALID_PRIVILEGES', `Disallowed privilege: ${p}`);
    }
    return upper;
  });
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') {
    return '';
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return String(v ?? '');
    }
  }
  return '';
}

function jsonResp(status, body) {
  return { status, headers: { 'content-type': 'application/json' }, body };
}

export async function handlePgRequest(req, pools) {
  const method = String(req?.method || 'GET').toUpperCase();
  const reqPath = String(req?.path || '/').split('?')[0] || '/';
  const query = req?.query && typeof req.query === 'object' ? req.query : {};
  const body = req?.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const role = headerValue(req?.headers, 'x-servant-mcp-role') || 'readonly';
  const confirm = headerValue(req?.headers, 'x-servant-confirm') || (typeof body.confirm === 'string' ? body.confirm : '');

  try {
    // 1. Cluster status
    if (method === 'GET' && reqPath === '/status') {
      assertRole(role, 'readonly');
      const pool = getPool(pools, role);
      const t0 = Date.now();
      const res = await pool.query(
        "SELECT version() AS version, current_database() AS database, current_user AS active_user, (SELECT count(*)::int FROM pg_stat_activity) AS active_connections",
        []
      );
      return jsonResp(200, {
        ok: true,
        latencyMs: Date.now() - t0,
        role,
        ...(res.rows[0] || {}),
      });
    }

    // 2. Databases CRUD
    if (method === 'GET' && reqPath === '/dbs') {
      assertRole(role, 'readonly');
      const pool = getPool(pools, role);
      const res = await pool.query(
        "SELECT datname AS name, pg_get_userbyid(datdba) AS owner, pg_database_size(datname) AS size_bytes FROM pg_database WHERE datistemplate = false ORDER BY datname",
        []
      );
      return jsonResp(200, { databases: res.rows });
    }
    if (method === 'POST' && reqPath === '/dbs') {
      assertRole(role, 'pg-admin');
      const dbName = assertIdent(body.name, 'database name');
      if (PROTECTED_DBS.has(dbName.toLowerCase())) {
        throw new PgPluginError(403, 'PROTECTED_DATABASE', `Database "${dbName}" is protected`);
      }
      const ownerSql = body.owner ? ` OWNER ${qIdent(body.owner, 'owner')}` : '';
      const sql = `CREATE DATABASE ${qIdent(dbName, 'database name')}${ownerSql}`;
      if (body.dryRun) {
        return jsonResp(200, { dryRun: true, sql });
      }
      await getPool(pools, 'pg-admin').query(sql, []);
      return jsonResp(201, { created: true, name: dbName });
    }
    let m = matchPath('/dbs/:name', reqPath);
    if (method === 'DELETE' && m) {
      assertRole(role, 'pg-admin');
      const dbName = assertIdent(m.name, 'database name');
      if (PROTECTED_DBS.has(dbName.toLowerCase())) {
        throw new PgPluginError(403, 'PROTECTED_DATABASE', `Refusing to drop system database "${dbName}"`);
      }
      assertConfirm(confirm, dbName);
      await getPool(pools, 'pg-admin').query(`DROP DATABASE IF EXISTS ${qIdent(dbName, 'database name')}`, []);
      return jsonResp(200, { dropped: true, name: dbName });
    }

    // 3. Schemas CRUD
    if (method === 'GET' && reqPath === '/schemas') {
      assertRole(role, 'readonly');
      const res = await getPool(pools, role).query(
        "SELECT schema_name AS name, schema_owner AS owner FROM information_schema.schemata WHERE schema_name NOT LIKE 'pg_%' AND schema_name <> 'information_schema' ORDER BY schema_name",
        []
      );
      return jsonResp(200, { schemas: res.rows });
    }
    if (method === 'POST' && reqPath === '/schemas') {
      assertRole(role, 'pg-admin');
      const schemaName = assertIdent(body.name, 'schema name');
      if (PROTECTED_SCHEMAS.has(schemaName.toLowerCase())) {
        throw new PgPluginError(403, 'PROTECTED_SCHEMA', `Schema "${schemaName}" is protected`);
      }
      const authSql = body.owner ? ` AUTHORIZATION ${qIdent(body.owner, 'owner')}` : '';
      await getPool(pools, 'pg-admin').query(`CREATE SCHEMA IF NOT EXISTS ${qIdent(schemaName, 'schema name')}${authSql}`, []);
      return jsonResp(201, { created: true, name: schemaName });
    }
    m = matchPath('/schemas/:name', reqPath);
    if (method === 'DELETE' && m) {
      assertRole(role, 'pg-admin');
      const schemaName = assertIdent(m.name, 'schema name');
      if (PROTECTED_SCHEMAS.has(schemaName.toLowerCase())) {
        throw new PgPluginError(403, 'PROTECTED_SCHEMA', `Refusing to drop protected schema "${schemaName}"`);
      }
      assertConfirm(confirm, schemaName);
      const cascade = body.cascade === true ? ' CASCADE' : ' RESTRICT';
      await getPool(pools, 'pg-admin').query(`DROP SCHEMA IF EXISTS ${qIdent(schemaName, 'schema name')}${cascade}`, []);
      return jsonResp(200, { dropped: true, name: schemaName });
    }

    // 4. Tables & Columns CRUD
    if (method === 'GET' && reqPath === '/tables') {
      assertRole(role, 'readonly');
      const schema = query.schema ? assertIdent(query.schema, 'schema') : null;
      const res = schema
        ? await getPool(pools, role).query(
            "SELECT schemaname AS schema, relname AS name, n_live_tup::bigint AS estimated_rows FROM pg_stat_user_tables WHERE schemaname = $1 ORDER BY relname",
            [schema]
          )
        : await getPool(pools, role).query(
            "SELECT schemaname AS schema, relname AS name, n_live_tup::bigint AS estimated_rows FROM pg_stat_user_tables ORDER BY schemaname, relname",
            []
          );
      return jsonResp(200, { tables: res.rows });
    }
    m = matchPath('/tables/:name', reqPath);
    if (method === 'GET' && m) {
      assertRole(role, 'readonly');
      const schema = assertIdent(query.schema || 'public', 'schema');
      const table = assertIdent(m.name, 'table');
      const cols = await getPool(pools, role).query(
        "SELECT column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS default_value FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position",
        [schema, table]
      );
      const idxs = await getPool(pools, role).query(
        "SELECT indexname AS name, indexdef AS definition FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname",
        [schema, table]
      );
      return jsonResp(200, { schema, name: table, columns: cols.rows, indexes: idxs.rows });
    }
    if (method === 'POST' && reqPath === '/tables') {
      assertRole(role, 'operator');
      const tblSql = qTable(body.schema || 'public', body.name);
      const columns = Array.isArray(body.columns) ? body.columns : [];
      if (columns.length === 0 || columns.length > 64) {
        throw new PgPluginError(400, 'INVALID_COLUMNS', 'columns must contain 1..64 definitions');
      }
      const colDefs = columns.map((col) => {
        const cName = qIdent(col.name, 'column name');
        const cType = validateColumnType(col.type);
        const parts = [cName, cType];
        if (col.primaryKey) parts.push('PRIMARY KEY');
        if (col.unique) parts.push('UNIQUE');
        if (col.notNull) parts.push('NOT NULL');
        return parts.join(' ');
      });
      const sql = `CREATE TABLE IF NOT EXISTS ${tblSql} (${colDefs.join(', ')})`;
      await getPool(pools, role).query(sql, []);
      return jsonResp(201, { created: true, table: body.name, schema: body.schema || 'public' });
    }
    if (method === 'PATCH' && m) {
      assertRole(role, 'operator');
      const tblSql = qTable(body.schema || 'public', m.name);
      const action = String(body.action || 'add_column');
      if (action === 'add_column') {
        const colName = qIdent(body.column?.name, 'column name');
        const colType = validateColumnType(body.column?.type);
        const notNull = body.column?.notNull ? ' NOT NULL' : '';
        await getPool(pools, role).query(`ALTER TABLE ${tblSql} ADD COLUMN IF NOT EXISTS ${colName} ${colType}${notNull}`, []);
        return jsonResp(200, { altered: true, table: m.name, action });
      }
      if (action === 'rename_column') {
        const fromCol = qIdent(body.from, 'column name');
        const toCol = qIdent(body.to, 'new column name');
        await getPool(pools, role).query(`ALTER TABLE ${tblSql} RENAME COLUMN ${fromCol} TO ${toCol}`, []);
        return jsonResp(200, { altered: true, table: m.name, action });
      }
      throw new PgPluginError(400, 'INVALID_ACTION', `Unsupported alter action: ${action}`);
    }
    if (method === 'DELETE' && m) {
      assertRole(role, 'operator');
      const table = assertIdent(m.name, 'table');
      assertConfirm(confirm, table);
      const tblSql = qTable(body.schema || query.schema || 'public', table);
      await getPool(pools, role).query(`DROP TABLE IF EXISTS ${tblSql}`, []);
      return jsonResp(200, { dropped: true, table });
    }

    // 5. Indexes
    if (method === 'POST' && reqPath === '/indexes') {
      assertRole(role, 'operator');
      const idxName = qIdent(body.name, 'index name');
      const tblSql = qTable(body.schema || 'public', body.table);
      const cols = Array.isArray(body.columns) ? body.columns.map((c) => qIdent(c, 'column')) : [];
      if (cols.length === 0) {
        throw new PgPluginError(400, 'INVALID_COLUMNS', 'columns must be a non-empty array');
      }
      const uniqueSql = body.unique ? 'UNIQUE ' : '';
      await getPool(pools, role).query(`CREATE ${uniqueSql}INDEX IF NOT EXISTS ${idxName} ON ${tblSql} (${cols.join(', ')})`, []);
      return jsonResp(201, { created: true, name: body.name });
    }
    m = matchPath('/indexes/:name', reqPath);
    if (method === 'DELETE' && m) {
      assertRole(role, 'operator');
      const idxName = assertIdent(m.name, 'index name');
      assertConfirm(confirm, idxName);
      const schema = qIdent(body.schema || query.schema || 'public', 'schema');
      await getPool(pools, role).query(`DROP INDEX IF EXISTS ${schema}.${qIdent(idxName, 'index name')}`, []);
      return jsonResp(200, { dropped: true, name: idxName });
    }

    // 6. Roles / Users CRUD (passwords never echoed)
    if (method === 'GET' && reqPath === '/users') {
      assertRole(role, 'readonly');
      const res = await getPool(pools, role).query(
        "SELECT rolname AS name, rolsuper AS is_superuser, rolcreatedb AS can_create_db, rolcreaterole AS can_create_role, rolcanlogin AS can_login FROM pg_roles WHERE rolname NOT LIKE 'pg_%' ORDER BY rolname",
        []
      );
      return jsonResp(200, { users: res.rows });
    }
    if (method === 'POST' && reqPath === '/users') {
      assertRole(role, 'pg-admin');
      const userName = assertIdent(body.name, 'role name');
      if (PROTECTED_ROLES.has(userName.toLowerCase())) {
        throw new PgPluginError(403, 'PROTECTED_ROLE', `Role "${userName}" is protected`);
      }
      const password = String(body.password || '');
      if (password.length < 12) {
        throw new PgPluginError(400, 'WEAK_PASSWORD', 'password must be at least 12 characters');
      }
      const loginFlag = body.canLogin === false ? 'NOLOGIN' : 'LOGIN';
      const createDbFlag = body.canCreateDb === true ? 'CREATEDB' : 'NOCREATEDB';
      const safePass = password.replace(/'/g, "''");
      await getPool(pools, 'pg-admin').query(
        `CREATE ROLE ${qIdent(userName, 'role name')} ${loginFlag} NOSUPERUSER ${createDbFlag} NOCREATEROLE PASSWORD '${safePass}'`,
        []
      );
      return jsonResp(201, { created: true, name: userName, canLogin: body.canLogin !== false });
    }
    m = matchPath('/users/:name/rotate-password', reqPath);
    if (method === 'POST' && m) {
      assertRole(role, 'pg-admin');
      const userName = assertIdent(m.name, 'role name');
      if (PROTECTED_ROLES.has(userName.toLowerCase())) {
        throw new PgPluginError(403, 'PROTECTED_ROLE', `Refusing to rotate protected role "${userName}" via plugin`);
      }
      const password = String(body.password || '');
      if (password.length < 12) {
        throw new PgPluginError(400, 'WEAK_PASSWORD', 'password must be at least 12 characters');
      }
      const safePass = password.replace(/'/g, "''");
      await getPool(pools, 'pg-admin').query(`ALTER ROLE ${qIdent(userName, 'role name')} WITH PASSWORD '${safePass}'`, []);
      return jsonResp(200, { rotated: true, name: userName });
    }
    m = matchPath('/users/:name', reqPath);
    if (method === 'DELETE' && m) {
      assertRole(role, 'pg-admin');
      const userName = assertIdent(m.name, 'role name');
      if (PROTECTED_ROLES.has(userName.toLowerCase())) {
        throw new PgPluginError(403, 'PROTECTED_ROLE', `Refusing to drop protected role "${userName}"`);
      }
      assertConfirm(confirm, userName);
      await getPool(pools, 'pg-admin').query(`DROP ROLE IF EXISTS ${qIdent(userName, 'role name')}`, []);
      return jsonResp(200, { dropped: true, name: userName });
    }

    // 7. Grants
    if (method === 'GET' && reqPath === '/grants') {
      assertRole(role, 'readonly');
      const res = await getPool(pools, role).query(
        "SELECT grantee, table_schema AS schema, table_name AS table, privilege_type AS privilege FROM information_schema.role_table_grants WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY grantee, table_schema, table_name LIMIT 200",
        []
      );
      return jsonResp(200, { grants: res.rows });
    }
    if (method === 'POST' && (reqPath === '/grants' || reqPath === '/grants/revoke')) {
      assertRole(role, 'pg-admin');
      const isRevoke = reqPath === '/grants/revoke';
      const privs = validatePrivileges(body.privileges).join(', ');
      const targetRole = qIdent(body.role, 'role name');
      const tblSql = qTable(body.schema || 'public', body.table);
      const sql = isRevoke
        ? `REVOKE ${privs} ON TABLE ${tblSql} FROM ${targetRole}`
        : `GRANT ${privs} ON TABLE ${tblSql} TO ${targetRole}`;
      await getPool(pools, 'pg-admin').query(sql, []);
      return jsonResp(200, { ok: true, action: isRevoke ? 'revoke' : 'grant', role: body.role, table: body.table });
    }

    // 8. Rows CRUD
    m = matchPath('/rows/:table', reqPath);
    if (method === 'GET' && m) {
      assertRole(role, 'readonly');
      const tblSql = qTable(query.schema || 'public', m.table);
      const limit = Math.max(1, Math.min(500, Number(query.limit) || 50));
      const offset = Math.max(0, Number(query.offset) || 0);
      const res = await getPool(pools, role).query(`SELECT * FROM ${tblSql} LIMIT $1 OFFSET $2`, [limit, offset]);
      return jsonResp(200, { rows: res.rows, count: res.rows.length, limit, offset });
    }
    if (method === 'POST' && m) {
      assertRole(role, 'operator');
      const tblSql = qTable(body.schema || 'public', m.table);
      const data = body.data && typeof body.data === 'object' && !Array.isArray(body.data) ? body.data : null;
      if (!data || Object.keys(data).length === 0) {
        throw new PgPluginError(400, 'INVALID_DATA', 'body.data must be a non-empty object');
      }
      const keys = Object.keys(data);
      const cols = keys.map((k) => qIdent(k, 'column'));
      const placeholders = keys.map((_, idx) => `$${idx + 1}`);
      const values = keys.map((k) => data[k]);
      const res = await getPool(pools, role).query(
        `INSERT INTO ${tblSql} (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`,
        values
      );
      return jsonResp(201, { row: res.rows[0] || null });
    }
    m = matchPath('/rows/:table/:id', reqPath);
    if (method === 'PATCH' && m) {
      assertRole(role, 'operator');
      const tblSql = qTable(body.schema || 'public', m.table);
      const data = body.data && typeof body.data === 'object' && !Array.isArray(body.data) ? body.data : null;
      if (!data || Object.keys(data).length === 0) {
        throw new PgPluginError(400, 'INVALID_DATA', 'body.data must be a non-empty object');
      }
      const keys = Object.keys(data);
      const assigns = keys.map((k, idx) => `${qIdent(k, 'column')} = $${idx + 1}`);
      const values = [...keys.map((k) => data[k]), m.id];
      const res = await getPool(pools, role).query(
        `UPDATE ${tblSql} SET ${assigns.join(', ')} WHERE id = $${keys.length + 1} RETURNING *`,
        values
      );
      return jsonResp(res.rowCount > 0 ? 200 : 404, { row: res.rows[0] || null, updated: res.rowCount > 0 });
    }
    if (method === 'DELETE' && m) {
      assertRole(role, 'operator');
      assertConfirm(confirm, m.id);
      const tblSql = qTable(body.schema || query.schema || 'public', m.table);
      const res = await getPool(pools, role).query(`DELETE FROM ${tblSql} WHERE id = $1`, [m.id]);
      return jsonResp(200, { deleted: res.rowCount > 0, id: m.id });
    }

    // 9. Bounded SQL Escape Hatch (pg-admin only + confirm='EXECUTE' + lexical guard)
    if (method === 'POST' && reqPath === '/sql') {
      assertRole(role, 'pg-admin');
      assertConfirm(confirm, 'EXECUTE');
      const readOnly = body.readOnly === true || String(body.mode || '').toLowerCase() === 'readonly';
      const validated = validateSqlStatement(body.sql, { readOnly });
      const params = Array.isArray(body.params) ? body.params : [];
      const res = await runInTx(getPool(pools, 'pg-admin'), async (tx) => {
        await tx.query('SET LOCAL statement_timeout = 2000', []);
        if (validated.readOnly) {
          await tx.query('SET LOCAL transaction_read_only = on', []);
        }
        return tx.query(validated.sql, params);
      });
      return jsonResp(200, {
        sqlKind: validated.kind,
        rowCount: res.rowCount ?? res.rows.length,
        rows: res.rows.slice(0, 500),
        truncated: res.rows.length > 500,
      });
    }

    // 10. Standardized Cross-Language Benchmark Routes
    if (method === 'POST' && reqPath === '/bench/seed') {
      assertRole(role, 'operator');
      const count = Math.max(1, Math.min(1000, Number(body.count) || 100));
      const res = await getPool(pools, role).query(
        `INSERT INTO bench.items (slug, title, payload, counter)
         SELECT 'item-' || g, 'Benchmark Item ' || g, jsonb_build_object('index', g), g
         FROM generate_series(1, $1) AS g
         ON CONFLICT (slug) DO NOTHING`,
        [count]
      );
      return jsonResp(200, { seeded: true, requested: count, inserted: res.rowCount ?? 0 });
    }
    m = matchPath('/bench/point-read/:id', reqPath);
    if (method === 'GET' && m) {
      assertRole(role, 'readonly');
      const itemId = Number.parseInt(m.id, 10);
      if (!Number.isFinite(itemId) || itemId < 1) {
        throw new PgPluginError(400, 'INVALID_ID', 'id must be a positive integer');
      }
      const res = await getPool(pools, role).query(
        'SELECT id, slug, title, payload, counter, updated_at FROM bench.items WHERE id = $1',
        [itemId]
      );
      return jsonResp(res.rows.length > 0 ? 200 : 404, { item: res.rows[0] || null });
    }
    if (method === 'GET' && reqPath === '/bench/list') {
      assertRole(role, 'readonly');
      const limit = Math.max(1, Math.min(500, Number(query.limit) || 50));
      const res = await getPool(pools, role).query(
        'SELECT id, slug, title, counter, updated_at FROM bench.items ORDER BY id ASC LIMIT $1',
        [limit]
      );
      return jsonResp(200, { items: res.rows, count: res.rows.length });
    }
    if (method === 'POST' && reqPath === '/bench/write') {
      assertRole(role, 'operator');
      const prefix = assertIdent(body.slugPrefix || 'bench', 'slugPrefix');
      const slug = `${prefix}_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
      const res = await getPool(pools, role).query(
        "INSERT INTO bench.items (slug, title, payload, counter) VALUES ($1, $2, $3::jsonb, 1) RETURNING id, slug, counter",
        [slug, `Bench ${slug}`, JSON.stringify({ ts: Date.now() })]
      );
      return jsonResp(201, { item: res.rows[0] || null });
    }
    if (method === 'POST' && reqPath === '/bench/tx') {
      assertRole(role, 'operator');
      const itemId = Math.max(1, Number.parseInt(String(body.itemId ?? 1), 10) || 1);
      const out = await runInTx(getPool(pools, role), async (tx) => {
        const updated = await tx.query(
          'UPDATE bench.items SET counter = counter + 1, updated_at = NOW() WHERE id = $1 RETURNING id, counter',
          [itemId]
        );
        const fetched = await tx.query('SELECT id, slug, counter FROM bench.items WHERE id = $1', [itemId]);
        return { updated: updated.rows[0] || null, item: fetched.rows[0] || null };
      });
      return jsonResp(200, { txOk: true, ...out });
    }

    return jsonResp(404, { error: true, code: 'ROUTE_NOT_FOUND', message: `No route for ${method} ${reqPath}` });
  } catch (err) {
    if (err instanceof PgPluginError) {
      return jsonResp(err.status, { error: true, code: err.code, message: redactSecrets(err.message) });
    }
    return jsonResp(500, { error: true, code: 'PG_ERROR', message: redactSecrets(err?.message || 'Database error') });
  }
}
