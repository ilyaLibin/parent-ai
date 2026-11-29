FROM python:3.12-slim

RUN apt-get update && \
    apt-get install -y --no-install-recommends ffmpeg && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY packages/fetcher/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY packages/fetcher/app.py packages/fetcher/fetch_core.py ./

# Unprivileged user; /state (cookies) and /fetch_tmp are volumes it owns.
RUN useradd --uid 10001 --create-home fetcher && mkdir -p /state /fetch_tmp && chown fetcher /state /fetch_tmp
USER fetcher

EXPOSE 5060
CMD ["gunicorn", "--bind", "0.0.0.0:5060", "--workers", "1", "--threads", "4", "--timeout", "240", "app:app"]
