FROM python:3.12-slim

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app.py .
COPY static ./static

ENV HOST=0.0.0.0 \
    PORT=8777 \
    PYTHONUNBUFFERED=1 \
    PULSE_CONFIG=/data/config.json

RUN mkdir -p /data
VOLUME ["/data"]

EXPOSE 8777
CMD ["python", "app.py"]
