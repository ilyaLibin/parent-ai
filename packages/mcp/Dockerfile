FROM node:20-slim

WORKDIR /app

# Copy workspace root config
COPY package.json package-lock.json ./

# Copy mcp package
COPY packages/mcp ./packages/mcp

# Install workspace dependencies
RUN npm ci --workspace=packages/mcp

WORKDIR /app/packages/mcp
CMD ["node", "--import", "tsx", "src/index.ts", "--http"]
