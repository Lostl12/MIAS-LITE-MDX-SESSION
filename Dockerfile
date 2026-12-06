FROM node:22-alpine

WORKDIR /app

RUN apk add --no-cache git

COPY package*.json ./
COPY scripts/ ./scripts/
RUN npm install --omit=dev --no-audit --no-fund

COPY . .

EXPOSE 3000

ENV NODE_ENV=production
ENV PORT=3000

CMD ["node", "index.js"]
