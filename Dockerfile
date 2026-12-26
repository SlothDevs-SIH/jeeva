# Jeeva in one container. The server is plain Node (it runs the TypeScript in server/ and src/engine/ directly,
# with no runtime npm packages), so the final image carries Node, the source it imports and the built site. Nothing else.

# ---- build: install dev tools, type-check, bundle the site into dist/
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

# ---- run
FROM node:24-alpine
ENV NODE_ENV=production \
    PORT=4600 \
    DATABASE_FILE=/app/data/jeeva.db
WORKDIR /app
# The server reads the road file from public/ and imports src/engine/*.ts at runtime, so both ship with it.
COPY --from=build /app/package.json ./
COPY --from=build /app/server ./server
COPY --from=build /app/src ./src
COPY --from=build /app/public ./public
COPY --from=build /app/dist ./dist
# Records (the SQLite file and the JSONL log) live in /app/data: mount a volume there or they are lost with the container.
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
VOLUME ["/app/data"]
EXPOSE 4600
# A container restarted by its health check is better than one that answers nothing. /healthz must be cheap and never need a login.
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4600)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# --lan binds 0.0.0.0, which a container needs to be reachable at all.
CMD ["node", "--disable-warning=ExperimentalWarning", "server/server.ts", "--lan"]
