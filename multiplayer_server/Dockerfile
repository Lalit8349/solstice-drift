FROM node:22-alpine
WORKDIR /app
COPY package.json server.js ./
EXPOSE 8765
EXPOSE 8766/udp
CMD ["node", "server.js"]
