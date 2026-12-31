# Self-hosted Always-On Agent: the unchanged Worker source on Node 22.
#
# Two stages: one `npm ci` over the whole npm workspace (single lockfile, single
# node_modules) and one bundle build; the runtime stage gets Node plus that one
# file. The entrypoint is packages/agent-selfhost/src/main.ts, which imports
# packages/worker-cf/src/index.ts straight from source with `.ts` specifiers and
# extensionless imports — so it cannot run without a TypeScript step.
#
# Why a bundle and not `node --experimental-transform-types`: the sources use
# TypeScript parameter properties (`packages/worker-cf/src/durable/object-core.ts`
# and others), which node's strip-only mode rejects with
# ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX, so the flag is the only way to run the tree
# directly — and `tsc` cannot emit runnable output here without editing the
# package's tsconfig (allowImportingTsExtensions + noEmit + `.ts` specifiers).
# esbuild resolves both specifier styles, inlines the `cloudflare:workers` stub,
# and lets the runtime image drop wrangler/miniflare/workerd entirely.
# shortcut: esbuild comes in transitively via wrangler's devDependency (pinned in
# package-lock.json); move it to a direct devDependency if wrangler drops it.

# --- ui bundle ---------------------------------------------------------------
# Data-only scratch image carrying the always-on chat UI at /ui. Published for
# amd64 and arm64 from the UI repository; override with --build-arg UI_IMAGE=….
ARG UI_IMAGE=ghcr.io/firmngin/always-on-agent-ui:latest
FROM ${UI_IMAGE} AS ui

# --- build -------------------------------------------------------------------
FROM node:22-bookworm-slim AS build
WORKDIR /repo

# Every workspace manifest plus the one lockfile, so the dependency layer is
# cached until a dependency actually changes. `npm ci` deletes node_modules and
# installs exactly the lockfile — same tree on every machine and every build.
COPY package.json package-lock.json ./
COPY packages/agent-selfhost/package.json ./packages/agent-selfhost/
COPY packages/worker-cf/package.json ./packages/worker-cf/
RUN npm ci --no-audit --no-fund

COPY packages ./packages
COPY scripts/fetch-pyodide.mjs ./scripts/fetch-pyodide.mjs

# One entry, one file: the self-host package's sources, the Worker's sources and
# the worker module stub all end up in dist/main.mjs. Code Mode adds the two
# assets @earendil-works/pi-codemode resolves beside its own module — its worker
# thread entry and quickjs-wasi's wasm — which a bundle would otherwise leave on
# disk in node_modules the runtime image does not have.
RUN node_modules/.bin/esbuild packages/agent-selfhost/src/main.ts \
      --bundle \
      --platform=node \
      --format=esm \
      --target=node22 \
      --outfile=dist/main.mjs \
      --alias:cloudflare:workers=./packages/agent-selfhost/src/cloudflare-workers-stub.mjs \
      --log-level=warning \
 && node_modules/.bin/esbuild node_modules/@earendil-works/pi-codemode/dist/runtime/worker.js \
      --bundle \
      --platform=node \
      --format=esm \
      --target=node22 \
      --outfile=dist/codemode-worker.mjs \
      --log-level=warning \
 && cp node_modules/quickjs-wasi/quickjs.wasm dist/quickjs.wasm \
 && node scripts/fetch-pyodide.mjs --out dist/pyodide \
 && node --check dist/main.mjs && node --check dist/codemode-worker.mjs

# --- runtime -----------------------------------------------------------------
FROM node:22-bookworm-slim AS runtime

ARG APP_BUILD=
ENV NODE_ENV=production \
    PORT=8787 \
    BIND_HOST=0.0.0.0 \
    DATA_DIR=/data \
    APP_BUILD=${APP_BUILD}

WORKDIR /app
COPY --from=build --chown=node:node /repo/dist/main.mjs ./main.mjs
# Code Mode: the worker thread entry and the QuickJS wasm, resolved beside
# main.mjs (packages/agent-selfhost/src/codemode.ts).
COPY --from=build --chown=node:node /repo/dist/codemode-worker.mjs ./codemode-worker.mjs
COPY --from=build --chown=node:node /repo/dist/quickjs.wasm ./quickjs.wasm
# run_python: the pinned Pyodide runtime and its Python libraries (~42 MB),
# resolved beside main.mjs (packages/agent-selfhost/src/python.ts).
COPY --from=build --chown=node:node /repo/dist/pyodide ./pyodide
# The chat UI SPA: index.html and its assets, served from /app/ui (the default
# UI_DIR beside main.mjs).
COPY --from=ui --chown=node:node /ui ./ui

# The one writable path: chat.sqlite, analytics.sqlite, files/ and the single-writer
# .lock.sqlite live here, so this is the only directory a named volume has to persist.
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]

# Never root: the process only needs its own data directory.
USER node

EXPOSE 8787

# GET / without Accept: text/html is the health route (JSON here; a browser
# Accept: text/html gets the bundled chat UI). It is read-only for work: it
# never claims, syncs or starts a turn. `node -e` instead of curl so the image
# needs no extra package.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/',{headers:{accept:'application/json'}}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

# Node handles SIGTERM itself: main.ts drains in-flight streams for up to 30s,
# closes SQLite and releases the data-directory lock before exiting 0.
STOPSIGNAL SIGTERM
CMD ["node", "--disable-warning=ExperimentalWarning", "main.mjs"]
