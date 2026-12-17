# ==============================================================================
# Stage 1: Build Luminous Gemini SPA Frontend (Vite)
# ==============================================================================
FROM node:22-bookworm-slim AS web-builder

WORKDIR /build/web
COPY web/package*.json ./
RUN npm ci --no-audit --no-fund 2>/dev/null || npm install --no-audit --no-fund
COPY web/ ./
RUN npm run build

# ==============================================================================
# Stage 2: Production Runtime (Node 22 + Official Chrome + Xvfb/X11 + Playwright)
# ==============================================================================
FROM node:22-bookworm-slim AS runtime

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    NODE_TYPE=master \
    PORT=18848 \
    HOST=:: \
    DATA_DIR=/app/data \
    WEB_DIST_DIR=/app/web/dist \
    ADMIN_INIT_USER=user \
    ADMIN_INIT_PASSWORD=password \
    DEFAULT_PROXY="" \
    NO_PROXY="localhost,127.0.0.1,::1" \
    CHROME_NATIVE_X11=1 \
    DISPLAY=:77 \
    CHROME_EXECUTABLE_PATH="" \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    LOCAL_TEXT_CACHE=1 \
    LOCAL_TEXT_SYNC_INTERVAL_MS=90000 \
    SLOT_MAX_CONCURRENT_TABS=6 \
    SHARED_BROWSER=0 \
    SLOT_IDLE_HIBERNATE_MS=0 \
    UPDATE_CHECK_DISABLED=1

# Install X11 virtual display, genuine OS input/clipboard tools, CJK fonts, gosu, tini, and Chrome libs
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      gnupg \
      gosu \
      tini \
      xvfb \
      xdotool \
      xclip \
      xauth \
      x11-utils \
      xdg-utils \
      fonts-liberation \
      fonts-noto-cjk \
      fonts-noto-color-emoji \
      libasound2 \
      libatk-bridge2.0-0 \
      libatk1.0-0 \
      libatspi2.0-0 \
      libcairo2 \
      libcups2 \
      libdbus-1-3 \
      libdrm2 \
      libgbm1 \
      libglib2.0-0 \
      libgtk-3-0 \
      libnspr4 \
      libnss3 \
      libpango-1.0-0 \
      libu2f-udev \
      libvulkan1 \
      libx11-6 \
      libx11-xcb1 \
      libxcb1 \
      libxcomposite1 \
      libxdamage1 \
      libxext6 \
      libxfixes3 \
      libxkbcommon0 \
      libxrandr2 \
      libxshmfence1 \
    && ARCH="$(dpkg --print-architecture)" \
    && if [ "$ARCH" = "amd64" ]; then \
         mkdir -p /etc/apt/keyrings \
         && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /etc/apt/keyrings/google-chrome.gpg \
         && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list \
         && apt-get update \
         && apt-get install -y --no-install-recommends google-chrome-stable; \
       elif [ "$ARCH" = "arm64" ]; then \
         apt-get install -y --no-install-recommends chromium \
         && ln -sf /usr/bin/chromium /usr/local/bin/google-chrome-stable; \
       else \
         echo "Unsupported architecture: $ARCH" >&2 && exit 1; \
       fi \
    && rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/*

WORKDIR /app/server
COPY server/package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund 2>/dev/null || npm install --omit=dev --no-audit --no-fund \
    && mkdir -p /opt/ms-playwright \
    && npx playwright install chromium \
    && chmod -R a+rX /opt/ms-playwright

COPY server/src ./src
COPY --from=web-builder /build/web/dist /app/web/dist
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh \
    && chmod +x /usr/local/bin/docker-entrypoint.sh \
    && mkdir -p /app/data \
    && chown -R node:node /app

EXPOSE 18848
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=8s --start-period=25s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT:-18848}/api/ready" || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "--max-http-header-size=131072", "/app/server/src/server.mjs"]
