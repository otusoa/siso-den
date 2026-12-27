FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN npm install --global pnpm@12.29.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/package.json
COPY apps/server/package.json apps/server/package.json
COPY packages/shared/package.json packages/shared/package.json
RUN pnpm install --frozen-lockfile
COPY apps/web/index.html apps/web/vite.config.ts apps/web/
COPY apps/web/src/ apps/web/src/
COPY apps/server/src/ apps/server/src/
COPY apps/server/poc/auth/auth.ts apps/server/poc/auth/schema.ts apps/server/poc/auth/
COPY apps/server/poc/db/schema.ts apps/server/poc/db/schema.ts
COPY apps/server/poc/storage/originals.ts apps/server/poc/storage/originals.ts
COPY packages/shared/src/ packages/shared/src/
RUN pnpm --filter @siso-den/web build

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=build --chown=node:node /app/apps/web/.output/ ./
USER node
ENV HOST=0.0.0.0 PORT=3000 BETTER_AUTH_TELEMETRY=false
EXPOSE 3000
CMD ["node", "server/index.mjs"]
