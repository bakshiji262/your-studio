FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y \
    curl git ripgrep python3 python3-pip build-essential ca-certificates \
    && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y nodejs \
    && rm -rf /var/lib/apt/lists/*

# Install strictly the official Claude Code harness
RUN npm install -g @anthropic-ai/claude-code

WORKDIR /opt/your-studio
COPY package.json server.mjs gateway.mjs ./
COPY workspace-seed ./workspace-seed
COPY public ./public
RUN npm install --omit=dev

RUN mkdir -p /workspace/uploads
ENV WORKSPACE_DIR=/workspace
ENV PORT=4096
EXPOSE 4096

CMD ["node", "server.mjs"]
