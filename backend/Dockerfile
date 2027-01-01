FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY scripts ./scripts
COPY src ./src
COPY migrations ./migrations
EXPOSE 3000

USER node
CMD ["node", "src/server.js"]
