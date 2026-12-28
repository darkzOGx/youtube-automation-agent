// Preloaded into test processes: any connection that leaves this machine fails loudly.
const net = require('net');
const connect = net.Socket.prototype.connect;

net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = options?.host;
  if (host && !['localhost', '127.0.0.1', '::1'].includes(host)) {
    console.log(`BLOCKED NETWORK CALL to ${host}`);
    throw new Error(`Network is blocked in tests: ${host}`);
  }
  return connect.apply(this, args);
};
