const assert = require('node:assert/strict');
const https = require('node:https');
const http = require('node:http');

async function main() {
  assert.throws(() => https.get('https://external.invalid/'), /Non-loopback connection blocked/);
  await assert.rejects(fetch('https://external.invalid/'), (error) => {
    return /Non-loopback connection blocked/.test(String(error.cause || error));
  });
  const server = http.createServer((request, response) => response.end('ok'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
    assert.equal(await response.text(), 'ok');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  process.stdout.write('Loopback guard verified for HTTPS, fetch, and local HTTP.\n');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
