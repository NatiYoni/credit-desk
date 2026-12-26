# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig*.json ./
COPY src src
COPY dev dev
RUN npm run build && npm run build:dev && npm prune --omit=dev --no-audit --no-fund

# Local stand-ins for company sign-in and the wallet. Only `--target dev` builds this, so they can't ship by accident.
FROM gcr.io/distroless/nodejs24-debian13:nonroot AS dev
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules node_modules
COPY package.json ./
COPY --from=build /app/dist-dev dist-dev

# No shell and no package manager. The API, the worker and the migration are the same image with another command,
# so what was tested together is released together.
FROM gcr.io/distroless/nodejs24-debian13:nonroot AS service
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules node_modules
COPY package.json ./
COPY migrations migrations
COPY web web
COPY --from=build /app/dist dist
USER 65532:65532
CMD ["dist/api.js"]
