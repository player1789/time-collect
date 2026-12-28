FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4173 \
    EVENT_YEAR=2027 \
    MAX_PARTICIPANTS=46 \
    DATABASE_PATH=/data/youkong.sqlite

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY server.js ./
COPY public ./public

RUN mkdir -p /data && chown -R node:node /app /data
USER node

VOLUME ["/data"]
EXPOSE 4173
STOPSIGNAL SIGTERM

CMD ["node", "server.js"]
