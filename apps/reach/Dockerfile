FROM rust:1.96.0-slim-bookworm AS rust
RUN rustup target add aarch64-unknown-linux-gnu

# Debian 10 supplies glibc 2.28 for both the native and cross linkers.
FROM debian:buster
RUN echo 'deb http://archive.debian.org/debian buster main' > /etc/apt/sources.list \
    && echo 'deb http://archive.debian.org/debian-security buster/updates main' >> /etc/apt/sources.list \
    && apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates git make gcc libc6-dev gcc-aarch64-linux-gnu libc6-dev-arm64-cross \
    && rm -rf /var/lib/apt/lists/*
COPY --from=rust /usr/local/rustup/toolchains/1.96.0-x86_64-unknown-linux-gnu /opt/rust
ENV PATH="/opt/rust/bin:${PATH}" \
    CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc
WORKDIR /src
# mblaze uses the same object paths for both architectures.
CMD make -B -C apps/reach package CC=gcc && \
    make -B -C apps/reach package CC=aarch64-linux-gnu-gcc HOST_ARCH=aarch64 RUST_TARGET=aarch64-unknown-linux-gnu
