FROM mcr.microsoft.com/devcontainers/typescript-node:24-bookworm

RUN apt-get update && export DEBIAN_FRONTEND=noninteractive \
    && apt-get -y install --no-install-recommends ripgrep \
    && rm -rf /var/lib/apt/lists/*

# Pre-create Claude Code config dir so the named volume is owned by node
RUN mkdir -p /home/node/.claude && chown -R node:node /home/node/.claude

# Pre-create the GitHub CLI config dir (mount point for the host's ~/.config/gh), otherwise ~/.config belongs to root
RUN mkdir -p /home/node/.config/gh && chown -R node:node /home/node/.config