FROM python:3.15-slim@sha256:0f67aa500f18586fe4e9bb124c4431661e28e5254fddab76027fc8b8fc751b8a
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --require-hashes -r /tmp/requirements.txt && rm /tmp/requirements.txt
WORKDIR /app
COPY app.py .
EXPOSE 8080 5678
# The debug listener is part of this tutorial image on purpose; in real
# deployments, add debugpy only to the sick pod you are diagnosing (see the
# tutorial's security notes).
CMD ["python", "-m", "debugpy", "--listen", "0.0.0.0:5678", "app.py"]
