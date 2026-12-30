# Benchmarking Methodology

SERVANT V1 measures four objective dimensions for minimal JSON API containers:

1. **Minimal Code Footprint**:
   - Total Lines of Code (LOC), non-empty lines, and raw UTF-8 byte count of the entry server file.
2. **Container Image Size (MB)**:
   - Final compressed/extracted Docker image footprint measured via `docker image inspect`.
3. **Runtime Memory Footprint (MB RSS)**:
   - Resident Set Size measured via `/proc/<pid>/status` (`VmRSS`) on Linux hosts or `docker stats` inside containers.
4. **JSON Response Latency (ms)**:
   - Cold-start readiness time + warm HTTP `GET /` p50, p95, and average latency across sequential and concurrent probes.

## Caveats for V1 Minimal Servers

- Python's stdlib `ThreadingHTTPServer` and PHP's `php -S` single-process CLI server are included to benchmark **minimum code and memory baseline**. For high-RPS production traffic, upgrade to `uvicorn`/`gunicorn` (Python) or `FrankenPHP`/`php-fpm` (PHP) in Sprint 2.
- Inside the SERVANT Studio web app, runtimes available on the host (`node`, `python3`) execute **live ephemeral process benchmarks**, while unavailable host runtimes (`go`, `php`) display calibrated container reference benchmarks clearly labeled as `Container Reference`.

## Automated Container Benchmarking (All 9 Variants)

`scripts/benchmark.sh` now measures all **9 variants**, including the 2-container `php-fpm-nginx` Compose stack (summing combined image bytes and container RSS across `php-fpm` and `nginx`). Each record captures `imageMb`, `rssMb`, `coldStartMs`, `p50Ms`, `p95Ms`, `avgLatencyMs`, and `requestsPerSec`. Set `BENCH_OUTPUT_JSON` to export structured JSON for trend tracking:

```bash
VARIANT=all REQUESTS=200 BENCH_OUTPUT_JSON=benchmark-results.json ./scripts/benchmark.sh
```

In GitHub Actions, `.github/workflows/benchmarks.yml` runs this script on a weekly schedule (`Sun 04:00 UTC`) and on manual `workflow_dispatch`, appending a Markdown table to `$GITHUB_STEP_SUMMARY` and uploading `benchmark-results.json` as a 30-day artifact. When the repository variable `SERVANT_SITE_URL` and secret `SERVANT_INGEST_TOKEN` are configured, the workflow also sends `benchmark-results.json` to `POST /api/history/ingest` (authenticated via server-side `BENCHMARK_INGEST_TOKEN`) so runs appear automatically in the published Benchmark History dashboard. Because shared CI runners exhibit noisy-neighbor variance, benchmarks are informational and never block pull requests. See [`docs/GITHUB_ACTIONS_TESTING_PLAN.md`](./GITHUB_ACTIONS_TESTING_PLAN.md).
