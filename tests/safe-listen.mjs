// Test fixture servers must not grab one of the ports that WHATWG fetch()
// blocks (e.g. 6000, 6566, 6665-6669, 10080). On this machine the Windows
// dynamic port range starts at 1024, so an OS-assigned ephemeral port can
// occasionally land on one of them and make fetch()-based tests flake with
// "bad port". Bind fixtures in a high, unblocked range and retry collisions.
import net from 'node:net';

const BASE_PORT = 20000;
const SPAN = 10000;

function randomPort() {
  return BASE_PORT + Math.floor(Math.random() * SPAN);
}

export function listenSafe(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    let attempts = 0;
    const tryListen = () => {
      const port = randomPort();
      const onError = (error) => {
        server.removeListener('listening', onListening);
        if ((error.code === 'EADDRINUSE' || error.code === 'EACCES') && attempts < 40) {
          attempts += 1;
          return tryListen();
        }
        reject(error);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(server);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    };
    tryListen();
  });
}

export function freeSafePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    let attempts = 0;
    const tryBind = async () => {
      const probe = net.createServer();
      probe.once('error', (error) => {
        if ((error.code === 'EADDRINUSE' || error.code === 'EACCES') && attempts < 40) {
          attempts += 1;
          return tryBind();
        }
        reject(error);
      });
      probe.listen(randomPort(), host, () => {
        const { port } = probe.address();
        probe.close(() => resolve(port));
      });
    };
    tryBind();
  });
}
