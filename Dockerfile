# syntax=docker/dockerfile:1
# 构建阶段：把 TS 打成一个压缩后的 server.js，运行镜像里不含源码目录
FROM node:24-alpine AS build

WORKDIR /app

COPY package.json ./
RUN npm install --no-audit --no-fund

COPY src ./src
RUN npm run build

FROM node:24-alpine

WORKDIR /app

# 只带打包产物和静态资源，不带 src
COPY --from=build /app/dist ./dist
COPY package.json ./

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

CMD ["node", "dist/server.js"]
