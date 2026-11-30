FROM python:3.12-slim

RUN apt-get update && \
    apt-get install -y --no-install-recommends ffmpeg && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY packages/fetcher/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Headless Chromium for the Instagram re-login (ig_login.py).
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN playwright install --with-deps chromium-headless-shell && chmod -R a+rX /ms-playwright

COPY packages/fetcher/app.py packages/fetcher/fetch_core.py packages/fetcher/ig_login.py ./

# Unprivileged user; /state (cookies) and /fetch_tmp are volumes it owns.
RUN useradd --uid 10001 --create-home fetcher && mkdir -p /state /fetch_tmp && chown fetcher /state /fetch_tmp
USER fetcher

EXPOSE 5070
CMD ["gunicorn", "--bind", "0.0.0.0:5070", "--workers", "1", "--threads", "4", "--timeout", "360", "app:app"]
