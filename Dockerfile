FROM node:20-slim AS base
WORKDIR /app
RUN apt-get update -y && apt-get install -y openssl ca-certificates && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run db:generate && npm run build

EXPOSE 8080
CMD ["sh", "-c", "npm run db:migrate && npm run start"]
