FROM node:24-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production \
    FOLD_DB=/data/store.sqlite \
    FOLD_HOST=0.0.0.0 \
    FOLD_PORT=4173

RUN mkdir -p /data && chown node:node /data
COPY *.js *.css ./
COPY online/ ./online/
COPY server/ ./server/

USER node
EXPOSE 4173
CMD ["node", "server/http.js"]
