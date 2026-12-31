FROM golang:1.27-alpine AS builder
WORKDIR /src
COPY go.mod ./
COPY main.go plugin_manager.go mcp_server.go pg_bridge.go ./
RUN go mod tidy && CGO_ENABLED=0 GOOS=linux go build -ldflags="-s -w" -o /servant-go-fiber .

FROM alpine:3.25
WORKDIR /app
RUN apk add --no-cache ca-certificates \
  && adduser -D -H servant \
  && mkdir -p /app/data/plugins /app/data/.staging /app/data/plugin-storage \
  && chown -R servant:servant /app/data \
  && chmod 0750 /app/data /app/data/plugins /app/data/.staging /app/data/plugin-storage
COPY --from=builder /servant-go-fiber ./servant-go-fiber

ENV PORT=3000
EXPOSE 3000

USER servant

HEALTHCHECK --interval=30s --timeout=3s --start-period=3s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1

CMD ["./servant-go-fiber"]
