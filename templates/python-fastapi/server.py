from datetime import datetime, timezone
from fastapi import FastAPI

app = FastAPI(title="servant-python-fastapi", docs_url=None, redoc_url=None)


@app.get("/health")
async def health():
    return {"status": "healthy", "runtime": "python-3.15-fastapi"}


@app.get("/")
async def root():
    return {
        "service": "servant",
        "runtime": "python-3.15-fastapi",
        "status": "ok",
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
