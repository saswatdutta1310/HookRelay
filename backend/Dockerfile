FROM rust:1-bookworm AS builder

WORKDIR /app

COPY Cargo.toml Cargo.lock ./
RUN mkdir -p src && \
    echo "pub fn _stub() {}" > src/lib.rs && \
    echo "fn main() {}" > src/main.rs && \
    cargo build --release --locked --bin hookrelay && \
    rm -rf src

COPY migrations ./migrations
COPY src ./src
RUN touch src/lib.rs src/main.rs && cargo build --release --locked --bin hookrelay

FROM debian:bookworm-slim AS runtime

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl && \
    rm -rf /var/lib/apt/lists/* && \
    useradd --system --uid 10001 --create-home --shell /usr/sbin/nologin hookrelay

WORKDIR /app

COPY --from=builder /app/target/release/hookrelay /app/hookrelay
COPY --from=builder /app/migrations /app/migrations

RUN chown -R hookrelay:hookrelay /app

USER hookrelay

EXPOSE 8080

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
    CMD curl -sf http://127.0.0.1:8080/healthz >/dev/null || exit 1

CMD ["/app/hookrelay"]
