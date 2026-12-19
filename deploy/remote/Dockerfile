# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS node
FROM rust:1-bookworm AS artifacts
COPY --from=node /usr/local/ /usr/local/
RUN apt-get update && apt-get install -y --no-install-recommends \
    clang cmake libayatana-appindicator3-dev librsvg2-dev libwebkit2gtk-4.1-dev \
    libxdo-dev pkg-config && rm -rf /var/lib/apt/lists/*
WORKDIR /source
COPY package.json package-lock.json .npmrc ./
RUN HUSKY=0 npm ci --no-audit --no-fund
COPY . .
RUN npm run build:remote-web && \
    CARGO_PROFILE_RELEASE_LTO=false CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16 \
    cargo build --release --locked -p vrcx-0 --bin vrcx-0 --no-default-features --jobs 4 && \
    mkdir /output && cp target/release/vrcx-0 /output/ && cp -a dist-web /output/dist

FROM debian:bookworm-slim AS api-runtime
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl dbus-daemon dbus-x11 fonts-dejavu-core libayatana-appindicator3-1 \
    libstdc++6 libwebkit2gtk-4.1-0 libxdo3 tini xauth xvfb && \
    rm -rf /var/lib/apt/lists/* && \
    useradd --uid 10001 --create-home --home-dir /data vrcx
WORKDIR /opt/vrcx-0
COPY --from=artifacts /output/vrcx-0 /opt/vrcx-0/
ENV VRCX_REMOTE_WEB_UI=0 VRCX_REMOTE_SUPERVISED=1 \
    VRCX_REMOTE_PORT=8789 \
    RUST_LOG=vrcx_0=info
USER vrcx
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "dbus-run-session", "--", "xvfb-run", "-a", "/opt/vrcx-0/vrcx-0", "--remote-server", "--data-dir", "/data"]

FROM api-runtime AS runtime
COPY --from=artifacts /output/dist/ /opt/vrcx-0/dist/
ENV VRCX_REMOTE_WEB_UI=1 VRCX_REMOTE_DIST=/opt/vrcx-0/dist
