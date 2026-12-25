/* Checks for a simulator's raw TCP listener, shared by the simulators' own tests. */
import net from 'node:net';

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* connect to a listener of this process → { client, sock }: both ends of the connection */
export async function bothEnds(port) {
  const emit = net.Server.prototype.emit;
  let sock = null;
  net.Server.prototype.emit = function (ev, s, ...rest) { if (ev === 'connection' && s.localPort === port) { sock = s; } return emit.call(this, ev, s, ...rest); };
  const client = net.connect(port, '127.0.0.1');
  client.on('error', () => {});
  try { for (let i = 0; i < 200 && !sock; i++) { await sleep(10); } } finally { net.Server.prototype.emit = emit; }
  return { client, sock };
}

/* the keep-alive delay (ms) the listener gives the sockets it accepts; null: none, a client that lost its power holds its slot for ever */
export async function keepAliveMs(port) {
  const set = net.Socket.prototype.setKeepAlive;
  const given = new Map();
  net.Socket.prototype.setKeepAlive = function (on, ms) { given.set(this, on ? ms : null); return set.call(this, on, ms); };
  try {
    const { client, sock } = await bothEnds(port);
    client.destroy();
    return given.get(sock) ?? null;
  } finally { net.Socket.prototype.setKeepAlive = set; }
}

/* send mb megabytes of one frame, faster than they can be answered → the bytes the listener has read after ms */
export async function bytesTaken(port, frame, { mb = 4, ms = 1500, hello } = {}) {
  const { client, sock } = await bothEnds(port);
  if (hello) { await hello(client); }
  client.write(Buffer.alloc(Math.floor(mb * 1e6 / frame.length) * frame.length, frame));
  await sleep(ms);
  const n = sock.bytesRead;
  client.destroy(); sock.destroy();
  return n;
}
