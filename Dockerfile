# One image for every service, worker, simulator and the test runner. ROLE picks what runs.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json drizzle.config.ts ./
COPY src ./src
COPY tests ./tests
ENV NODE_ENV=production
CMD ["npx", "tsx", "src/main.ts"]
