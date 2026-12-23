FROM node:20-slim

WORKDIR /home/user/app

ENV NODE_ENV=production
ENV PORT=7860
ENV DATA_DIR=/mnt/workspace

COPY package.json package-lock.json ./
RUN npm install --omit=dev --registry=https://registry.npmmirror.com

COPY server.js index.html ./

EXPOSE 7860

CMD ["node", "server.js"]
