FROM golang:1.27-alpine AS builder
WORKDIR /src
COPY go.mod main.go ./
RUN go mod tidy && CGO_ENABLED=0 GOOS=linux go build -ldflags="-s -w" -o /servant-go-fiber .

FROM alpine:3.25
WORKDIR /app
COPY --from=builder /servant-go-fiber ./servant-go-fiber

ENV PORT=3000
EXPOSE 3000

RUN adduser -D -H servant \
  && mkdir -p /app/data/plugins \
  && chown -R servant:servant /app/data
USER servant

HEALTHCHECK --interval=30s --timeout=3s --start-period=3s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1

CMD ["./servant-go-fiber"]
