# Stage 1: Build NestJS backend
FROM node:20-slim AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci --legacy-peer-deps

COPY . .
RUN npm run build

# Stage 2: Production runtime with Playwright Chromium (headless shell)
FROM node:20-slim AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

COPY package*.json ./
RUN npm ci --omit=dev --legacy-peer-deps && npm cache clean --force

# Install only Chromium headless shell + required OS libraries (saves disk vs full Playwright image)
RUN npx playwright install --with-deps chromium --only-shell \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public ./public

EXPOSE 4040

CMD ["node", "dist/main"]
