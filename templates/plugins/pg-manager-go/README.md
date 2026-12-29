# pg-manager-go (SERVANT Go WASM Plugin)

Pure-Go (`CGO_ENABLED=0` safe) PostgreSQL full-CRUD and benchmark plugin implementing all **31 canonical routes** against the host-owned `servant_db` ABI (`templates/go/pg_bridge.go` and `templates/go-fiber/pg_bridge.go`).

## Why `manifest.template.json`?
This repository ships a template manifest because `plugin.wasm` is compiled from Go/TinyGo inside your build environment (not pre-committed as a binary). **Never use a placeholder checksum in production** — compute the real SHA-256 of the built `plugin.wasm` and save it as `manifest.json`:

```bash
# Build WASM guest (TinyGo recommended for compact plugins)
tinygo build -o plugin.wasm -target wasi ./main.go ./pg_core.go

# Generate manifest.json with real SHA-256 digest
SHA=$(sha256sum plugin.wasm | awk '{print $1}')
sed "s/__REPLACE_WITH_SHA256_OF_BUILT_PLUGIN_WASM__/$SHA/" manifest.template.json > manifest.json

# Package into an uploadable SERVANT plugin archive
zip -j pg-manager-go-1.0.0.zip manifest.json plugin.wasm
```

## Run Unit Tests (requires Go toolchain or Docker)
```bash
go test -v ./...
```

## Wiring `PgHostBridge` to `pgxpool` (5-line host adapter)
Both `templates/go/pg_bridge.go` and `templates/go-fiber/pg_bridge.go` define the dependency-free `PgPool` interface so offline `go.mod` files stay clean. In production, add `github.com/jackc/pgx/v5/pgxpool` and bind your three role-scoped pools (`DATABASE_URL_RO`, `DATABASE_URL_RW`, `DATABASE_URL_ADMIN`) into `NewPgHostBridge(pools)`.
