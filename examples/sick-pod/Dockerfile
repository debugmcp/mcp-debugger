FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --require-hashes -r /tmp/requirements.txt && rm /tmp/requirements.txt
WORKDIR /app
COPY app.py .
EXPOSE 8080 5678
# The debug listener is part of this tutorial image on purpose; in real
# deployments, add debugpy only to the sick pod you are diagnosing (see the
# tutorial's security notes).
CMD ["python", "-m", "debugpy", "--listen", "0.0.0.0:5678", "app.py"]
