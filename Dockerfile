FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm install --ignore-scripts --omit=dev --no-audit --no-fund
COPY src ./src
# PORT 不写死: Railway 会注入 PORT, 本地不设时代码默认 8787
ENV HOST=0.0.0.0 HX_DATA_FILE=/app/data/db.json HX_TRUST_PROXY=1 NODE_ENV=production
VOLUME ["/app/data"]
EXPOSE 8787
CMD ["node", "src/server.js"]
