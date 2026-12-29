# SubSense — single self-contained image. The web UI is vanilla JS (no Node build step).
FROM python:3.12-slim

# Non-root runtime user.
RUN useradd --create-home --uid 10001 subsense

WORKDIR /app

# Install deps first for layer caching.
COPY backend/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# App package (importable as `subsense`).
COPY backend/subsense ./subsense

ENV SUBSENSE_DATA=/data \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

# /data holds config + secrets + history.db (mount a volume here).
RUN mkdir -p /data && chown -R subsense:subsense /data /app
VOLUME ["/data"]

USER subsense
EXPOSE 8080

CMD ["uvicorn", "subsense.main:app", "--host", "0.0.0.0", "--port", "8080"]
