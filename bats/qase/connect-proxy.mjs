/**
 * A minimal HTTP proxy for windows-network.bats. It supports only CONNECT,
 * because moproxy, which redirects the traffic of the VM, doesn't send any other
 * method.
 *
 * Usage: node connect-proxy.mjs
 * Listens on a free port of 127.0.0.1 and prints "listening <pid> <port>".
 * After that it prints "CONNECT <host>:<port>" for each request.
 */

import http from 'node:http';
import net from 'node:net';

const server = http.createServer((request, response) => {
  response.writeHead(405);
  response.end();
});

server.on('connect', (request, client, head) => {
  console.log(`CONNECT ${ request.url }`);

  const separator = request.url.lastIndexOf(':');
  const host = request.url.slice(0, separator);
  const port = Number(request.url.slice(separator + 1));
  const upstream = net.connect(port, host, () => {
    client.write('HTTP/1.1 200 Connection established\r\n\r\n');
    upstream.write(head);
    client.pipe(upstream).pipe(client);
  });

  upstream.on('error', () => client.destroy());
  client.on('error', () => upstream.destroy());
});

server.listen(0, '127.0.0.1', () => {
  console.log(`listening ${ process.pid } ${ server.address().port }`);
});
