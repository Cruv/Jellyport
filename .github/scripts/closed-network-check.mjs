/** Ends with code 1 unless only this machine can be reached (`closed-network.sh`). */
import dns from 'node:dns/promises';
import { once } from 'node:events';
import net from 'node:net';
import { networkInterfaces } from 'node:os';

function open(why) {
  console.error(why);
  process.exit(1);
}

const others = Object.keys(networkInterfaces()).filter((name) => name !== 'lo');
if (others.length) open(`There is a network besides loopback: ${others.join(' ')}`);

const server = net.createServer((socket) => socket.end()).listen(0, '127.0.0.1');
await once(server, 'listening');
const socket = net.connect(server.address().port, '127.0.0.1');
await once(socket, 'connect').catch(() => open('Loopback does not work.'));
socket.destroy();
server.close();

// A service of the machine could look names up for us through a file, which no network closes.
const answered = await dns.lookup('github.com').then(
  () => true,
  () => false,
);
if (answered) open('Names are still looked up outside.');
console.log('The network is closed: loopback works, and nothing else is there.');
