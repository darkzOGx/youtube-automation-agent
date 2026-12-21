# The Linux x64 SQLite binding needs glibc 2.38 or later.
FROM node:24-trixie-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3456 \
    FFMPEG_PATH=/usr/bin/ffmpeg

WORKDIR /app

# Install fonts and FFmpeg so slideshow rendering, kinetic captions, and Shorts work out of the box
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    ca-certificates \
    curl \
    fonts-liberation \
    fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && node -e "require('sqlite3'); require('sharp')"

COPY . .

RUN mkdir -p /app/data /app/config /app/logs /app/uploads /app/temp

EXPOSE 3456

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT}/health || exit 1

CMD ["node", "index.js"]
