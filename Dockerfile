# Builds TypeScript once, then runs only compiled code and production dependencies as an unprivileged user.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node public ./public
RUN mkdir -p /app/tmp/mock-email && chown -R node:node /app/tmp
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
