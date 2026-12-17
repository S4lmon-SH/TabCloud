# Manifests are copied before sources so dependency layers stay cached
# until a package.json or the lockfile changes.
FROM node:24-alpine AS base
WORKDIR /app
RUN npm install --global pnpm@9.15.9
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json ./apps/server/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY packages/shared/package.json ./packages/shared/package.json
COPY packages/compute/package.json ./packages/compute/package.json

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM base AS prod-deps
RUN pnpm install --prod --frozen-lockfile

FROM node:24-alpine AS runtime
LABEL org.opencontainers.image.source="https://github.com/S4lmon-SH/TabCloud" \
      org.opencontainers.image.description="TabCloud browser edge video processing server" \
      org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3001 FFMPEG_PATH=/usr/bin/ffmpeg
WORKDIR /app
RUN apk add --no-cache ffmpeg
COPY --from=prod-deps /app ./
COPY --from=build /app/apps/server/dist ./apps/server/dist
COPY --from=build /app/apps/web/dist ./apps/web/dist
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD node -e "fetch('http://127.0.0.1:3001/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/server/dist/index.cjs"]
