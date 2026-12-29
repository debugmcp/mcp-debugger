FROM gcc:16@sha256:e2338072078aed0635b9e06de17d9fe2692adbd6d86515523e9f7cb635dc2e34 AS build
WORKDIR /src
COPY app.cpp .
# DWARF stays in the binary (no strip) — the ephemeral debug container's
# CodeLLDB symbolicates from it; -gdwarf-4 -O0 for faithful lines and locals.
RUN g++ -std=c++17 -gdwarf-4 -O0 -o /pricer app.cpp

FROM debian:13-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979
RUN apt-get update && \
    apt-get install -y --no-install-recommends libstdc++6 && \
    rm -rf /var/lib/apt/lists/*
COPY --from=build /pricer /pricer
EXPOSE 8080
# No debug agent, no debug port — native code has nothing in-process to
# listen. The debugger arrives later as a kubectl debug ephemeral container.
CMD ["/pricer"]
