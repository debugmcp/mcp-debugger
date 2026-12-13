FROM python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --require-hashes -r /tmp/requirements.txt && rm /tmp/requirements.txt
WORKDIR /app
COPY app.py .
EXPOSE 8080 5678
# The debug listener is part of this tutorial image on purpose; in real
# deployments, add debugpy only to the sick pod you are diagnosing (see the
# tutorial's security notes).
CMD ["python", "-m", "debugpy", "--listen", "0.0.0.0:5678", "app.py"]
