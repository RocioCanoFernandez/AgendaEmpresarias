FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=3000 DATA_DIR=/data
COPY package.json ./
COPY server.mjs ./
COPY calendar.mjs ./
COPY dist ./dist
RUN npm install --omit=dev && mkdir -p /data && chown -R node:node /app /data
USER node
EXPOSE 3000
CMD ["npm", "start"]
