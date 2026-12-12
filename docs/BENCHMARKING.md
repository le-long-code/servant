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
