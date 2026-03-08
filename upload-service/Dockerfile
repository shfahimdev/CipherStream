FROM node:20-slim

# Install FFmpeg (includes ffprobe)
RUN apt-get update && \
    apt-get install -y --no-install-recommends ffmpeg && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.js pipeline.js storage.js ./

EXPOSE 4000

CMD ["node", "server.js"]
