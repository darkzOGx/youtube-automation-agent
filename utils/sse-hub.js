'use strict';

class SSEHub {
  constructor(options = {}) {
    this.clients = new Set();
    this.heartbeatMs = Math.max(5000, Number(options.heartbeatMs || 25000));
    this.heartbeatTimer = null;
  }

  ensureHeartbeat() {
    if (this.heartbeatTimer || this.clients.size === 0) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.clients.size === 0) {
        this.stopHeartbeat();
        return;
      }
      for (const client of this.clients) {
        try {
          client.res.write(': heartbeat\n\n');
        } catch (_error) {
          this.clients.delete(client);
        }
      }
    }, this.heartbeatMs);
    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref();
    }
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  subscribe(req, res, workspaceId = 'default') {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    const client = {
      res,
      workspaceId: String(workspaceId || 'default'),
      connectedAt: Date.now()
    };
    this.clients.add(client);
    this.ensureHeartbeat();

    this.send(client, 'connected', {
      workspaceId: client.workspaceId,
      timestamp: new Date().toISOString()
    });

    const cleanup = () => {
      this.clients.delete(client);
      if (this.clients.size === 0) this.stopHeartbeat();
    };
    req.on('close', cleanup);
    req.on('error', cleanup);
    return client;
  }

  send(client, event, data = {}) {
    try {
      const payload = JSON.stringify(data);
      client.res.write(`event: ${event}\ndata: ${payload}\n\n`);
    } catch (_error) {
      this.clients.delete(client);
    }
  }

  broadcast(event, data = {}, workspaceId = null) {
    if (this.clients.size === 0) return 0;
    let delivered = 0;
    for (const client of this.clients) {
      if (workspaceId && client.workspaceId !== workspaceId && event !== 'portfolio_updated') {
        continue;
      }
      this.send(client, event, {
        ...data,
        workspaceId: workspaceId || client.workspaceId,
        timestamp: new Date().toISOString()
      });
      delivered++;
    }
    return delivered;
  }

  closeAll() {
    this.stopHeartbeat();
    for (const client of this.clients) {
      try {
        client.res.end();
      } catch (_error) {
        // ignore closed sockets
      }
    }
    this.clients.clear();
  }
}

module.exports = { SSEHub };
