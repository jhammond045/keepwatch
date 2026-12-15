import { type AddressInfo, createServer, type Socket } from 'node:net';

/**
 * A loopback HTTP server that answers once with `status` and a body it keeps writing, 16 KiB a millisecond, until
 * the client closes the connection or 64 MB have gone. Chunked unless `contentLength` declares a length up front.
 * `closes()` waits up to two seconds for the client to close the connection and says whether it did; `stop()` shuts
 * the server down.
 */
export async function endlessBody(status: string, contentLength?: number) {
  const state = { written: 0, closed: false };
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => {
      state.closed = true;
    });
    socket.once('data', () => {
      const framing =
        contentLength === undefined ? 'Transfer-Encoding: chunked' : `Content-Length: ${String(contentLength)}`;
      socket.write(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\n${framing}\r\n\r\n`);
      const chunk = Buffer.alloc(16 * 1024, 32);
      const timer = setInterval(() => {
        if (socket.destroyed || state.written > 64 * 1024 * 1024) return clearInterval(timer);
        if (contentLength === undefined) socket.write(`${chunk.length.toString(16)}\r\n`);
        socket.write(chunk);
        if (contentLength === undefined) socket.write('\r\n');
        state.written += chunk.length;
      }, 1);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const closes = async () => {
    for (let i = 0; i < 200 && !state.closed; i++) await Bun.sleep(10);
    return state.closed;
  };
  const stop = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  };
  return { url, state, closes, stop };
}
