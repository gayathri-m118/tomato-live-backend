FROM node:22-alpine AS build
WORKDIR /app
COPY package.json ./
RUN npm install
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY openapi.yaml openapi.html ./
RUN npm run build && mkdir -p dist/db && cp src/db/schema.sql dist/db/schema.sql
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
RUN npm install --omit=dev
COPY --from=build /app/dist ./dist
COPY --from=build /app/openapi.yaml /app/openapi.html ./
EXPOSE 4000
CMD ["node","dist/src/server.js"]
