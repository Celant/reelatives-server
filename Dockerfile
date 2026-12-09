# The Reelatives server as an ordinary Node process, for running outside Cloudflare.
# Everything it stores (a SQLite file and the media) goes in /data: mount a volume there.
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.node.json ./
COPY src src
RUN npm run build:node

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data PORT=8787
COPY --from=build /app/dist/server.mjs dist/server.mjs
COPY migrations migrations
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
# Node's built-in SQLite still prints an "experimental" notice on start; it is the stable SQLite underneath.
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/server.mjs"]
