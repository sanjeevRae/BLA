# BLA — production image (Next.js standalone output).
# Build:  docker build -t bla:latest .
# Run via docker-compose.yml (env file + file-storage volume).

FROM node:22-alpine AS deps
WORKDIR /app
RUN apk add --no-cache libc6-compat openssl
COPY package.json package-lock.json ./
COPY prisma ./prisma
# postinstall runs `prisma generate`; schema is copied above.
RUN npm ci

FROM node:22-alpine AS builder
WORKDIR /app
RUN apk add --no-cache libc6-compat openssl
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npx prisma generate && npm run build

# Cron sidecar: runs scripts/cron-loop.sh (hourly tracking
# maintenance + daily ops summary, docs/deployment-guide.md §8).
# Needs the full node_modules (tsx is a devDependency), src/ (the
# scripts import the service layer via the @/ alias — resolved by
# scripts/tsconfig.json) and the Prisma schema/client. Kept out of
# the runner image so the app image stays light.
FROM node:22-alpine AS cron
WORKDIR /app
RUN apk add --no-cache libc6-compat openssl tzdata
ENV NODE_ENV=production
ENV TZ=Asia/Kathmandu
# Heap ceiling below the compose mem_limit (384m) so V8 GCs hard
# before the kernel OOM-kills the sidecar mid-job.
ENV NODE_OPTIONS=--max-old-space-size=256

RUN addgroup --system --gid 1001 nodejs \
  && adduser --system --uid 1001 nextjs

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/tsconfig.json ./tsconfig.json
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/src ./src
COPY --from=builder /app/scripts ./scripts

USER nextjs
CMD ["sh", "scripts/cron-loop.sh"]

FROM node:22-alpine AS runner
WORKDIR /app
RUN apk add --no-cache libc6-compat openssl wget
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
# Uploaded files live on a mounted volume (see docker-compose.yml),
# never inside the image.
ENV FILE_STORAGE_DIR=/app/storage/files
# Heap ceiling below the compose mem_limit (768m): GC pressure
# before OOM-kill. Uploads are capped at 10 MB and streamed, so
# 512 MB of old-space is generous for this workload.
ENV NODE_OPTIONS=--max-old-space-size=512

RUN addgroup --system --gid 1001 nodejs \
  && adduser --system --uid 1001 nextjs \
  && mkdir -p /app/storage/files \
  && chown -R nextjs:nodejs /app/storage

COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
# Prisma schema + generated client for runtime queries.
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma ./node_modules/@prisma

USER nextjs
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health >/dev/null 2>&1 || exit 1
CMD ["node", "server.js"]
