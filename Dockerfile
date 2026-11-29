FROM node:20-slim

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
COPY server.js ./
COPY public ./public

# Listen on all interfaces inside the container; APP_PASSWORD must be set at runtime.
ENV HOST=0.0.0.0
EXPOSE 10000
CMD ["node", "server.js"]
