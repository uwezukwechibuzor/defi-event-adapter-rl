# ── deps: install only production lockfile ────────────────────────────────────
# Pin the digest in production: docker manifest inspect node:24-bookworm-slim
# and replace the tag with node:24-bookworm-slim@sha256:<digest>
FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

# ── verifier: runs npm run verify inside the container ────────────────────────
FROM node:24-bookworm-slim AS verifier
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN chown -R node:node /app
USER node
ENV VITEST_CACHE_DIR=/tmp/vite
ENV CI=true
CMD ["npm", "run", "verify"]

# ── grader: grades a submission mounted at /submission ───────────────────────
FROM node:24-bookworm-slim AS grader
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN chown -R node:node /app && mkdir -p /out && chown node:node /out
USER node
ENV VITEST_CACHE_DIR=/tmp/vite
ENV CI=true
ENTRYPOINT ["npm", "run", "grade", "--"]
