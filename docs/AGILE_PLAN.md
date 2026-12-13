# Agile Implementation Plan (Optimized for Google AI Studio)

SERVANT is structured into focused, single-conversation sprints designed for **Google AI Studio Build** and **Planning** sessions. Each sprint ends with verifiable outputs, unit tests, and a copy-ready next prompt.

## Sprint Overview

| Sprint | Focus | Mode | Status |
| :--- | :--- | :--- | :--- |
| **Sprint 1 (V1)** | 4 LTS minimal JSON servers, Coolify compose generator, live Node/Python host benchmarker, GitHub docs | Build (Ultra) | Complete |
| **Sprint 2 (V1.1)** | Production variants (Fastify / FastAPI / Fiber / FrankenPHP & PHP-FPM + Nginx) + Stdlib vs. Production comparison toggles | Build (Ultra) | Complete |
| **Sprint 3 (V1.2)** | Cloud SQL (PostgreSQL) benchmark history, Firebase Auth, >10% regression flags, PR Markdown exporter, and Coolify webhook audit log | Plan + Build | Complete |
| **Sprint 4 (V2.0)** | Agent-native CLI & MCP server endpoint so autonomous coding agents can request and verify templates programmatically | Build | Next |
| **Sprint 5 (V2.1)** | Multi-region container probe runner + GitHub repository ZIP/PR exporter | Build | Planned |
| **Sprint 6 (V2.2)** | Common Framework & Dynamic ZIP Plugin System (`manifest.json`, `/admin/plugins/*`, `wazero` / `worker_threads` / `importlib` / `ZipArchive`) | Plan + Build | Planned |

## Conversation Hygiene Rules for AI Studio

1. **One vertical slice per conversation**: Keep each prompt scoped to 1–2 user-facing workflows and 1 verification pass.
2. **State persistence boundary**: Use local files + `localStorage` for V1/V1.1 stateless tooling; introduce Firestore or Cloud SQL in Sprint 3 only when multi-user history or shared leaderboards are required.
3. **Copy-ready handoff**: Always end every session with the next Sprint Prompt and recommended AI Studio Mode (`Build` vs `Plan`).
