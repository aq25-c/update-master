# syntax=docker/dockerfile:1
FROM node:24-alpine

WORKDIR /app

# 零依赖：只拷源码，不做 npm install
COPY package.json ./
COPY src ./src

ENV NODE_ENV=production \
    PORT=8877 \
    DATA_DIR=/data

RUN addgroup -S app && adduser -S app -G app \
    && mkdir -p /data && chown -R app:app /app /data

USER app
VOLUME ["/data"]
EXPOSE 8877

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8877)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.ts"]
