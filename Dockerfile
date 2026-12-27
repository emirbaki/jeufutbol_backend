# 1. All packages, for the compiler
FROM node:24-slim AS deps
WORKDIR /usr/src/app
COPY package*.json ./
# The postinstall script applies the patches
COPY patches ./patches/
RUN npm ci --no-audit --no-fund

# 2. Only the packages that the app needs, and the embedding model.
# No step here reads the source, so a code change takes this stage from the build cache.
FROM node:24-slim AS runtime-deps
WORKDIR /usr/src/app
COPY package*.json ./
COPY patches ./patches/
# The package brings its library for macOS and Windows too
RUN npm ci --omit=dev --no-audit --no-fund \
  && rm -rf node_modules/onnxruntime-node/bin/napi-v3/darwin node_modules/onnxruntime-node/bin/napi-v3/win32
ENV XENOVA_CACHE_DIR=/usr/src/app/models
COPY scripts/download-model.js ./scripts/
RUN node scripts/download-model.js

# 3. The compiled app
FROM deps AS build
COPY . .
RUN npm run build

# 4. The image that runs
FROM node:24-slim
WORKDIR /usr/src/app
ENV XENOVA_CACHE_DIR=/usr/src/app/models
COPY --from=runtime-deps /usr/src/app/node_modules ./node_modules
COPY --from=runtime-deps /usr/src/app/models ./models
COPY package.json ./
# GraphQL writes its schema here at the start
COPY src/schema.gql ./src/
# Dokploy writes the settings into .env before the build, and the app reads that file.
# .env.example is always there, so the pattern matches also without a .env.
COPY .env* ./
COPY --from=build /usr/src/app/dist ./dist

EXPOSE 3001

# The compiled migrations start faster than ts-node. "exec" lets Node get the stop signal.
CMD ["sh", "-c", "node node_modules/typeorm/cli.js migration:run -d dist/database/data-source.js && exec node dist/main"]
