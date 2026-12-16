FROM node:24-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
RUN mkdir -p /app/data
ENV PORT=8080
EXPOSE 8080
CMD ["node", "src/server.js"]
