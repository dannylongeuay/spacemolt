# -- Dependencies stage --
FROM oven/bun:1-alpine AS deps

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# -- Check stage: typecheck the sources (fails the build on type errors) --
FROM oven/bun:1-alpine AS check

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY tsconfig.json ./
COPY src ./src
RUN bun run typecheck

# -- Runtime stage --
FROM oven/bun:1-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY --from=check /app/src ./src

# The bot's learned memory (belts, prices) lives here; mount a volume to keep it.
RUN mkdir -p data && chown bun:bun data
VOLUME ["/app/data"]

USER bun

# Requires SPACEMOLT_CLERK_API_KEY at runtime.
CMD ["bun", "run", "src/index.ts"]
