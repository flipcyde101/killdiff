const net = require('node:net');

const originalConnect = net.Socket.prototype.connect;
const allowedHosts = new Set(['localhost', '127.0.0.1', '::1', '::ffff:127.0.0.1']);

net.Socket.prototype.connect = function (...args) {
  let options = args[0];
  if (Array.isArray(options)) options = options[0];
  if (typeof options === 'number') {
    options = { host: typeof args[1] === 'string' ? args[1] : 'localhost' };
  }
  if (typeof options === 'string') {
    return originalConnect.apply(this, args);
  }
  if (options && typeof options === 'object' && !options.path) {
    const host = String(options.host || options.hostname || 'localhost').toLowerCase();
    if (!allowedHosts.has(host)) {
      throw new Error(`Non-loopback connection blocked in experiment: ${host}`);
    }
  }
  return originalConnect.apply(this, args);
};
