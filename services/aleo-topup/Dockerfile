# Build from the repository root: docker build -f services/aleo-topup/Dockerfile -t aleo-topup .
FROM node:22-slim
WORKDIR /app
COPY . .
RUN npm ci --no-audit --no-fund && mkdir /data && chown node /data
USER node
WORKDIR /app/services/aleo-topup
ENV DB_FILE=/data/aleo-topup.db
VOLUME /data
EXPOSE 4022
CMD ["node", "--import", "tsx", "-C", "x402-aleo-source", "src/server.ts"]
