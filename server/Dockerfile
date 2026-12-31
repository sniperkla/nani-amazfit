# Stage 1: Build optimized release binary
FROM rust:slim-bookworm AS builder
WORKDIR /app
COPY Cargo.toml Cargo.lock* ./
RUN mkdir src && echo "fn main() {}" > src/main.rs && cargo build --release && rm -rf src

COPY src ./src
RUN touch src/main.rs && cargo build --release

# Stage 2: Minimal runtime image
FROM debian:bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -m -u 10001 appuser

WORKDIR /app
COPY --from=builder /app/target/release/tg-nav-server /usr/local/bin/tg-nav-server

RUN mkdir -p /app/data && chown -R appuser:appuser /app/data
USER appuser

ENV BIND_ADDR=0.0.0.0:3200
ENV DATABASE_PATH=/app/data/tg_nav.db
EXPOSE 3200

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD ["/usr/local/bin/tg-nav-server", "--healthcheck"]

ENTRYPOINT ["/usr/local/bin/tg-nav-server"]
