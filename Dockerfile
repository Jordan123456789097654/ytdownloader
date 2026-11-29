FROM node:22-slim

# ffmpeg is needed for merging video/audio and MP3 conversion.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Install yt-dlp into a virtualenv and point the server at it.
RUN python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir -U yt-dlp
ENV PYTHON=/opt/venv/bin/python
ENV NODE_ENV=production

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY public ./public

# Database and session data live here; mount a persistent disk at /app/data on Render.
ENV DATA_DIR=/app/data
ENV HOST=0.0.0.0
EXPOSE 10000
CMD ["node", "server/index.js"]
