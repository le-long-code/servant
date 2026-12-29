import { handlePgRequest } from './pg-core.mjs';

let pools = null;

function createPoolAdapter(pgPool) {
  return {
    query: (sql, params) => pgPool.query(sql, params),
    async withTx(fn) {
      const client = await pgPool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn({ query: (sql, params) => client.query(sql, params) });
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    end: () => pgPool.end(),
  };
}

export async function register(ctx) {
  // Prefer host-provided db binding when available; otherwise lazily load optional `pg` driver.
  if (ctx?.db?.pools) {
    pools = ctx.db.pools;
    return;
  }
  const env = ctx?.env || process.env;
  const dsns = {
    readonly: env.DATABASE_URL_RO || env.DATABASE_URL || '',
    operator: env.DATABASE_URL_RW || env.DATABASE_URL || '',
    'pg-admin': env.DATABASE_URL_ADMIN || '',
  };
  pools = {};
  if (!dsns.readonly && !dsns.operator && !dsns['pg-admin']) {
    return;
  }
  try {
    const pgMod = await import('pg');
    const Pool = pgMod.Pool || pgMod.default?.Pool;
    for (const [role, dsn] of Object.entries(dsns)) {
      if (dsn) {
        pools[role] = createPoolAdapter(new Pool({ connectionString: dsn, max: role === 'pg-admin' ? 2 : 5 }));
      }
    }
  } catch {
    // Leaves pools empty so routes fail closed with 503 POSTGRES_UNCONFIGURED until `pg` is installed.
    pools = {};
  }
}

export async function handle(req) {
  return handlePgRequest(req, pools || {});
}

export async function teardown() {
  if (pools) {
    for (const adapter of Object.values(pools)) {
      if (typeof adapter?.end === 'function') {
        await adapter.end();
      }
    }
  }
  pools = null;
}
