"""SERVANT Python pg-manager plugin entrypoint (optional psycopg v3 or host db binding)."""

from __future__ import annotations

import os
from typing import Any

from pg_core import handle_pg_request

_POOLS: dict[str, Any] = {}


class _PsycopgAdapter:
    def __init__(self, dsn: str, psycopg_mod: Any) -> None:
        self._dsn = dsn
        self._psycopg = psycopg_mod

    def query(self, sql: str, params: list[Any] | None = None) -> dict[str, Any]:
        with self._psycopg.connect(self._dsn, autocommit=True) as conn:
            with conn.cursor() as cur:
                cur.execute(sql, params or [])
                if cur.description is None:
                    return {"rows": [], "rowCount": cur.rowcount or 0}
                cols = [d.name for d in cur.description]
                rows = [dict(zip(cols, r)) for r in cur.fetchall()]
                return {"rows": rows, "rowCount": cur.rowcount or len(rows)}

    def with_tx(self, fn: Any) -> Any:
        with self._psycopg.connect(self._dsn, autocommit=False) as conn:
            class _Tx:
                def query(self, sql: str, params: list[Any] | None = None) -> dict[str, Any]:
                    with conn.cursor() as cur:
                        cur.execute(sql, params or [])
                        if cur.description is None:
                            return {"rows": [], "rowCount": cur.rowcount or 0}
                        cols = [d.name for d in cur.description]
                        rows = [dict(zip(cols, r)) for r in cur.fetchall()]
                        return {"rows": rows, "rowCount": cur.rowcount or len(rows)}

            out = fn(_Tx())
            conn.commit()
            return out


def register(ctx: Any) -> None:
    global _POOLS
    host_db = getattr(ctx, "db", None)
    if isinstance(host_db, dict) and isinstance(host_db.get("pools"), dict):
        _POOLS = host_db["pools"]
        return

    env = getattr(ctx, "env", None) or os.environ
    dsns = {
        "readonly": env.get("DATABASE_URL_RO") or env.get("DATABASE_URL") or "",
        "operator": env.get("DATABASE_URL_RW") or env.get("DATABASE_URL") or "",
        "pg-admin": env.get("DATABASE_URL_ADMIN") or "",
    }
    _POOLS = {}
    if not any(dsns.values()):
        return
    try:
        import psycopg  # type: ignore[import-not-found]
    except Exception:
        return
    for role, dsn in dsns.items():
        if dsn:
            _POOLS[role] = _PsycopgAdapter(dsn, psycopg)


def handle(req: dict[str, Any]) -> dict[str, Any]:
    return handle_pg_request(req, _POOLS)


def teardown() -> None:
    global _POOLS
    _POOLS = {}
