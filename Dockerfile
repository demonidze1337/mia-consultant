# syntax=docker/dockerfile:1
# ---------------------------------------------------------------------------
# MIA Consultant — multi-stage production image (Node 22+, built-in SQLite)
# ---------------------------------------------------------------------------

FROM node:22-bookworm-slim AS build
WORKDIR /app

# Workspace manifests first for a cache-friendly install.
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/integrations/package.json packages/integrations/
COPY packages/channels/package.json packages/channels/
COPY packages/widget/package.json packages/widget/
COPY apps/server/package.json apps/server/
COPY apps/studio/package.json apps/studio/
COPY tsconfig.json tsconfig.base.json tsconfig.typecheck.json ./
RUN npm ci

# Sources.
COPY packages ./packages
COPY apps ./apps
COPY knowledge ./knowledge

# Build every workspace: core → integrations → channels → widget → studio → server.
RUN npm run build

# ---------------------------------------------------------------------------

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    MIA_DATA_DIR=/app/data \
    MIA_KNOWLEDGE_DIR=/app/knowledge \
    MIA_STUDIO_DIST=/app/apps/studio/dist \
    MIA_WIDGET_SCRIPT=/app/packages/widget/dist/mia-widget.js

COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/apps ./apps
COPY --from=build /app/knowledge ./knowledge

RUN mkdir -p /app/data

EXPOSE 3000
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "--experimental-sqlite", "apps/server/dist/index.js"]
