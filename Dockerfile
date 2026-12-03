# Stage 1: Build both client (Vite) and server (TypeScript)
FROM node:22-slim AS builder

WORKDIR /app

# Install workspace package dependencies cleanly
COPY shared ./shared
COPY server/package.json server/package-lock.json ./server/
COPY client/package.json client/package-lock.json ./client/

RUN npm --prefix server ci --no-audit --no-fund && \
    npm --prefix client ci --no-audit --no-fund

# Copy application sources and build production bundles
COPY server ./server
COPY client ./client

RUN npm --prefix server run build && \
    npm --prefix client run build

# Stage 2: Minimal production runtime
FROM node:22-slim AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8080

# Install production-only server dependencies
COPY server/package.json server/package-lock.json ./server/
RUN npm --prefix server ci --omit=dev --no-audit --no-fund && \
    mkdir -p /app/server/uploads

# Copy built artifacts and standalone public persona knowledge assets
COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/client/dist ./client/dist
COPY knowledge ./knowledge

EXPOSE 8080

CMD ["node", "server/dist/server/src/index.js"]
