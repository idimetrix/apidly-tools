# Runs the Apidly Cloud MCP server (stdio). No npm dependencies: the server loads the SDK from ../sdk-js.
FROM node:22-alpine
WORKDIR /app
COPY sdk-js/src ./sdk-js/src
COPY sdk-js/package.json ./sdk-js/package.json
COPY mcp/bin ./mcp/bin
COPY mcp/src ./mcp/src
COPY mcp/package.json ./mcp/package.json
ENV NODE_ENV=production
# Set APIDLY_API_KEY at run time. Add --allow-writes to let the assistant launch servers.
ENTRYPOINT ["node", "/app/mcp/bin/apidly-mcp.js"]
