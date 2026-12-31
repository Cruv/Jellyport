FROM node:24.22.3-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig*.json vite.config.ts ./
COPY CHANGELOG.md ./
COPY scripts/changelog.mjs scripts/changelog.d.mts ./scripts/
COPY server ./server
COPY frontend ./frontend
ARG JELLYPORT_REVISION
RUN npm run build && \
    if [ -n "$JELLYPORT_REVISION" ]; then \
      printf '%s\n' "$JELLYPORT_REVISION" | grep -Eq '^[a-f0-9]{40}$' && \
      printf '%s\n' "$JELLYPORT_REVISION" > dist/build-revision.txt; \
    fi

FROM node:24.22.3-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS runtime
LABEL org.opencontainers.image.source="https://github.com/Cruv/Jellyport" \
      org.opencontainers.image.description="Jellyport - Jellyfin accounts for the members of a Discord server, and the move from Emby"
WORKDIR /app
COPY package.json package-lock.json ./
RUN apt-get update && \
    apt-get upgrade --yes --no-install-recommends && \
    rm -rf /var/lib/apt/lists/* && \
    npm ci --omit=dev --ignore-scripts && \
    rm -rf /usr/local/lib/node_modules/npm /opt/yarn-* /root/.npm && \
    rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/yarn /usr/local/bin/yarnpkg && \
    groupadd --system --gid 10001 jellyport && \
    useradd --system --uid 10001 --gid 10001 --create-home jellyport && \
    mkdir /data /work && chown jellyport:jellyport /data /work
# Includes the optional network-isolated snapshot-helper entry point.
COPY --from=build /app/dist ./dist
RUN find dist node_modules -type f -name '*.map' -delete
USER jellyport
ENV NODE_ENV=production JELLYPORT_DATA_DIR=/data HOST=0.0.0.0 PORT=8000
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD node -e "fetch('http://127.0.0.1:8000/health',{signal:AbortSignal.timeout(3000)}).then(r=>{if(!r.ok)process.exitCode=1}).catch(()=>{process.exitCode=1})"
CMD ["node", "dist/server/index.js"]
