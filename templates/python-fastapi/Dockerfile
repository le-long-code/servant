FROM python:3.15-slim

WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY server.py plugin_manager.py mcp_server.py ./

ENV PYTHONUNBUFFERED=1
ENV PYTHONDONTWRITEBYTECODE=1
ENV PORT=3000
EXPOSE 3000

RUN useradd -r -s /bin/false servant \
  && mkdir -p /app/data/plugins \
  && chown -R servant:servant /app/data
USER servant

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:3000/health')" || exit 1

CMD ["sh", "-c", "uvicorn server:app --host 0.0.0.0 --port ${PORT:-3000} --workers 2 --no-access-log"]
