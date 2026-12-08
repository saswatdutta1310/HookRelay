FROM rust:1-bookworm AS builder

WORKDIR /app

COPY Cargo.toml Cargo.lock ./
RUN mkdir -p src && \
    echo "fn main() {}" > src/main.rs && \
    cargo build --release --locked && \
    rm -rf src

COPY src ./src
RUN touch src/main.rs && cargo build --release --locked --bin hookrelay-receiver

FROM debian:bookworm-slim AS runtime

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl && \
    rm -rf /var/lib/apt/lists/* && \
    useradd --system --uid 10002 --create-home --shell /usr/sbin/nologin receiver

WORKDIR /app

COPY --from=builder /app/target/release/hookrelay-receiver /app/hookrelay-receiver
RUN chown -R receiver:receiver /app

USER receiver

EXPOSE 9000

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=5 \
    CMD curl -sf http://127.0.0.1:9000/received >/dev/null || exit 1

CMD ["/app/hookrelay-receiver"]
