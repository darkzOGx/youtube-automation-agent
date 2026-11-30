#!/usr/bin/env node
'use strict';

// Backwards-compatible entrypoint referenced by mcp/content-strategy-agent.mcp.json.
// Delegates directly to the unified YouTube Automation Agent MCP server.
const { startMCPServer } = require('../mcp/server');

if (require.main === module) {
  startMCPServer().catch(error => {
    process.stderr.write(`MCP server failed: ${error.message}\n`);
    process.exit(1);
  });
}

module.exports = { startMCPServer };
