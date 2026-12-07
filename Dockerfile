FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=3000 DATA_DIR=/data
COPY package.json ./
COPY server.mjs ./
COPY calendar.mjs ./
COPY media.mjs ./
COPY policy.mjs ./
COPY dist ./dist
COPY index.html app.js styles.css ./dist/
RUN npm install --omit=dev \
    && cp node_modules/add-to-calendar-button/dist/atcb.min.js dist/atcb.min.js \
    && mkdir -p /data && chown -R node:node /app /data
USER node
EXPOSE 3000
CMD ["npm", "start"]
