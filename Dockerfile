FROM node:20-alpine
WORKDIR /app
COPY server.js ./
COPY index.html ./
COPY teacher.html ./
COPY manifest.webmanifest ./
COPY icon-*.png ./
COPY bg*.jpg ./
COPY data/ ./data/
ENV HOST=0.0.0.0
ENV PORT=8788
EXPOSE 8788
CMD ["node", "server.js"]
