'use strict';
/**
 * Solstice Drift — Ultra-Low-Latency 10-Player Cross-Platform Room Server
 * ZERO external npm dependencies! Pure Node.js (http + crypto + dgram).
 *
 * Supports:
 *  - WebSocket (ws:// / wss://) on PORT (default 8765): PC, Mobile & WebGL browsers in the SAME room!
 *  - Optional UDP Bridge on UDP_PORT (default 8766): raw UDP ultra-low-latency relay for PC/Mobile!
 *  - Static HTTP server for WebGL build (../unity_solstice_drift/BuildWebGL) so Wi-Fi/mobile players
 *    can open http://<LAN_IP>:8765/ directly in their browser and join the exact same room!
 *  - Max 10 players per room, 6-char room codes, synchronized 3-2-1-GO race start, live checkpoints/finish,
 *    clock sync ping/pong, TCP_NODELAY enabled on every socket for minimum latency.
 */

const http = require('http');
const crypto = require('crypto');
const dgram = require('dgram');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = parseInt(process.env.PORT || '8765', 10);
const UDP_PORT = parseInt(process.env.UDP_PORT || '8766', 10);
const MAX_PLAYERS = 10;
const WS_GUID = '258EAFA5-E914-47DA-95CD-AB5CA35B11AB';

// Binary packet types (must match NetProtocol.cs exactly!)
const PKT_STATE = 0x01;       // 42-byte ultra-compact car state
const PKT_PING  = 0x02;       // 9-byte ping (type:1, clientTimeMs:8)
const PKT_PONG  = 0x03;       // 17-byte pong (type:1, clientTimeMs:8, serverTimeMs:8)
const PKT_HELLO_UDP = 0x04;   // 10-byte UDP registration (type:1, slot:1, roomCode:6, token:2)

const WEBGL_DIR = path.resolve(__dirname, '..', 'unity_solstice_drift', 'BuildWebGL');

const rooms = new Map();       // code -> Room
const clients = new Set();     // Set<Client>
const udpClients = new Map();  // "ip:port" -> Client

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeRoomCode() {
  for (let attempt = 0; attempt < 100; attempt++) {
    let code = '';
    for (let i = 0; i < 6; i++) code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    if (!rooms.has(code)) return code;
  }
  return 'R' + Date.now().toString(36).slice(-5).toUpperCase();
}

function getLanIp() {
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const net of ifs[name] || []) {
      if (net.family === 'IPv4' && !net.internal && !net.address.startsWith('169.254')) return net.address;
    }
  }
  return '127.0.0.1';
}

// ---------------------------------------------------------------------------
// Minimal Zero-Dependency RFC 6455 WebSocket Frame Encoder / Decoder
// ---------------------------------------------------------------------------
function encodeWsFrame(payloadBuf, opcode) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function sendJson(client, obj) {
  if (!client || client.closed || !client.socket || client.socket.destroyed) return;
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  client.socket.write(encodeWsFrame(buf, 0x01));
}

function sendBinaryWs(client, buf) {
  if (!client || client.closed || !client.socket || client.socket.destroyed) return;
  client.socket.write(encodeWsFrame(buf, 0x02));
}

function sendBinaryToClient(client, buf) {
  if (!client || client.closed) return;
  if (client.udpAddr && udpSocket) {
    // Ultra-low-latency raw UDP path for native PC/Mobile clients!
    udpSocket.send(buf, client.udpPort, client.udpAddr);
  } else {
    sendBinaryWs(client, buf);
  }
}

function broadcastJson(room, obj, exceptClient = null) {
  const frame = encodeWsFrame(Buffer.from(JSON.stringify(obj), 'utf8'), 0x01);
  for (const c of room.clients) {
    if (c === exceptClient || c.closed || !c.socket || c.socket.destroyed) continue;
    c.socket.write(frame);
  }
}

function broadcastState(room, buf, senderClient) {
  let wsFrame = null;
  for (const c of room.clients) {
    if (c === senderClient || c.closed) continue;
    if (c.udpAddr && udpSocket) {
      udpSocket.send(buf, c.udpPort, c.udpAddr);
    } else if (c.socket && !c.socket.destroyed) {
      if (!wsFrame) wsFrame = encodeWsFrame(buf, 0x02);
      c.socket.write(wsFrame);
    }
  }
}

// ---------------------------------------------------------------------------
// Room Management (max 10 players!)
// ---------------------------------------------------------------------------
function roomSummary(room) {
  const players = [];
  for (const c of room.clients) {
    players.push({
      slot: c.slot,
      name: c.name,
      veh: c.veh,
      plat: c.platform,
      isHost: c === room.host,
      ping: c.pingMs,
      cp: c.cp,
      score: c.score,
      finished: c.finished,
      finishMs: c.finishMs,
    });
  }
  players.sort((a, b) => a.slot - b.slot);
  return {
    type: 'room',
    code: room.code,
    track: room.track,
    state: room.state,
    goTimeMs: room.goTimeMs,
    players,
    serverTimeMs: Date.now(),
    maxPlayers: MAX_PLAYERS,
    udpPort: UDP_PORT,
  };
}

function freeSlot(room) {
  const used = new Set();
  for (const c of room.clients) used.add(c.slot);
  for (let i = 0; i < MAX_PLAYERS; i++) if (!used.has(i)) return i;
  return -1;
}

function leaveRoom(client) {
  const room = client.room;
  if (!room) return;
  room.clients.delete(client);
  if (client.udpKey) udpClients.delete(client.udpKey);
  client.udpAddr = null;
  client.udpPort = 0;
  client.udpKey = null;
  client.room = null;
  if (room.clients.size === 0) {
    rooms.delete(room.code);
    console.log(`[ROOM] Closed empty room ${room.code}`);
    return;
  }
  if (room.host === client) {
    room.host = room.clients.values().next().value;
  }
  broadcastJson(room, roomSummary(room));
}

function handleJsonMsg(client, msg) {
  switch (msg.type) {
    case 'create': {
      leaveRoom(client);
      const code = makeRoomCode();
      const room = {
        code,
        host: client,
        track: msg.track === 'outerlimits' ? 'outerlimits' : 'goa',
        state: 'lobby', // lobby | countdown | racing
        goTimeMs: 0,
        clients: new Set([client]),
      };
      client.room = room;
      client.slot = 0;
      client.name = String(msg.name || 'Player 1').slice(0, 16);
      client.veh = String(msg.veh || 'truck').slice(0, 12);
      client.platform = String(msg.plat || 'PC').slice(0, 8);
      client.udpToken = Math.floor(Math.random() * 65535);
      client.cp = 0; client.score = 0; client.finished = false; client.finishMs = 0;
      rooms.set(code, room);
      sendJson(client, { type: 'joined', code, slot: client.slot, udpToken: client.udpToken, udpPort: UDP_PORT, serverTimeMs: Date.now() });
      broadcastJson(room, roomSummary(room));
      console.log(`[ROOM] Created ${code} by ${client.name} (${client.platform})`);
      break;
    }
    case 'join': {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) { sendJson(client, { type: 'error', message: `Room ${code} not found` }); return; }
      if (room.clients.size >= MAX_PLAYERS) { sendJson(client, { type: 'error', message: `Room ${code} is full (10/10)` }); return; }
      leaveRoom(client);
      const slot = freeSlot(room);
      client.room = room;
      client.slot = slot;
      client.name = String(msg.name || `Player ${slot + 1}`).slice(0, 16);
      client.veh = String(msg.veh || 'truck').slice(0, 12);
      client.platform = String(msg.plat || 'PC').slice(0, 8);
      client.udpToken = Math.floor(Math.random() * 65535);
      client.cp = 0; client.score = 0; client.finished = false; client.finishMs = 0;
      room.clients.add(client);
      sendJson(client, { type: 'joined', code, slot, udpToken: client.udpToken, udpPort: UDP_PORT, serverTimeMs: Date.now() });
      broadcastJson(room, roomSummary(room));
      console.log(`[ROOM] ${client.name} (${client.platform}) joined ${code} [${room.clients.size}/${MAX_PLAYERS}]`);
      break;
    }
    case 'list': {
      const list = [];
      for (const r of rooms.values()) {
        list.push({ code: r.code, track: r.track, count: r.clients.size, max: MAX_PLAYERS, state: r.state });
      }
      sendJson(client, { type: 'rooms', list });
      break;
    }
    case 'quick_match': {
      leaveRoom(client);
      let target = null;
      for (const r of rooms.values()) {
        if (r.clients.size < MAX_PLAYERS && r.state === 'lobby') { target = r; break; }
      }
      if (!target) {
        for (const r of rooms.values()) {
          if (r.clients.size < MAX_PLAYERS) { target = r; break; }
        }
      }
      if (target) {
        const slot = freeSlot(target);
        client.room = target; client.slot = slot;
        client.name = String(msg.name || `Player ${slot + 1}`).slice(0, 16);
        client.veh = String(msg.veh || 'truck').slice(0, 12);
        client.platform = String(msg.plat || 'PC').slice(0, 8);
        client.udpToken = Math.floor(Math.random() * 65535);
        client.cp = 0; client.score = 0; client.finished = false; client.finishMs = 0;
        target.clients.add(client);
        sendJson(client, { type: 'joined', code: target.code, slot, udpToken: client.udpToken, udpPort: UDP_PORT, serverTimeMs: Date.now() });
        broadcastJson(target, roomSummary(target));
        console.log(`[QUICK] ${client.name} (${client.platform}) matched into ${target.code} [${target.clients.size}/${MAX_PLAYERS}]`);
      } else {
        const code = makeRoomCode();
        const room = { code, host: client, track: msg.track === 'outerlimits' ? 'outerlimits' : 'goa', state: 'lobby', goTimeMs: 0, clients: new Set([client]) };
        client.room = room; client.slot = 0;
        client.name = String(msg.name || 'Player 1').slice(0, 16);
        client.veh = String(msg.veh || 'truck').slice(0, 12);
        client.platform = String(msg.plat || 'PC').slice(0, 8);
        client.udpToken = Math.floor(Math.random() * 65535);
        client.cp = 0; client.score = 0; client.finished = false; client.finishMs = 0;
        rooms.set(code, room);
        sendJson(client, { type: 'joined', code, slot: 0, udpToken: client.udpToken, udpPort: UDP_PORT, serverTimeMs: Date.now() });
        broadcastJson(room, roomSummary(room));
        console.log(`[QUICK] Created fresh room ${code} for ${client.name} (${client.platform})`);
      }
      break;
    }
    case 'leave': {
      leaveRoom(client);
      sendJson(client, { type: 'left' });
      break;
    }
    case 'update': {
      if (!client.room) return;
      if (msg.veh) client.veh = String(msg.veh).slice(0, 12);
      if (msg.name) client.name = String(msg.name).slice(0, 16);
      if (msg.track && client === client.room.host) client.room.track = msg.track === 'outerlimits' ? 'outerlimits' : 'goa';
      broadcastJson(client.room, roomSummary(client.room));
      break;
    }
    case 'start_race': {
      const room = client.room;
      if (!room || room.host !== client) return;
      if (msg.track) room.track = msg.track === 'outerlimits' ? 'outerlimits' : 'goa';
      room.state = 'racing';
      room.goTimeMs = Date.now() + 3600; // Synchronized 3-2-1-GO!
      for (const c of room.clients) { c.cp = 0; c.score = 0; c.finished = false; c.finishMs = 0; }
      broadcastJson(room, { type: 'race_start', track: room.track, goTimeMs: room.goTimeMs, serverTimeMs: Date.now() });
      broadcastJson(room, roomSummary(room));
      console.log(`[RACE] Started in ${room.code} (${room.track}) with ${room.clients.size} players`);
      break;
    }
    case 'progress': {
      if (!client.room) return;
      client.cp = msg.cp | 0;
      client.score = Math.max(0, Math.floor(Number(msg.score) || 0));
      if (msg.finished && !client.finished) {
        client.finished = true;
        client.finishMs = Math.max(0, Math.floor(Date.now() - client.room.goTimeMs));
      }
      broadcastJson(client.room, roomSummary(client.room));
      break;
    }
    case 'ping': {
      if (typeof msg.rtt === 'number') client.pingMs = Math.round(msg.rtt);
      sendJson(client, { type: 'pong', t: msg.t, s: Date.now() });
      break;
    }
  }
}

function handleBinaryMsg(client, buf) {
  if (buf.length < 1) return;
  const type = buf[0];
  if (type === PKT_PING && buf.length >= 9) {
    const pong = Buffer.allocUnsafe(17);
    pong[0] = PKT_PONG;
    buf.copy(pong, 1, 1, 9);
    pong.writeDoubleLE(Date.now(), 9);
    sendBinaryToClient(client, pong);
    return;
  }
  if (type === PKT_STATE && buf.length >= 42 && client.room) {
    // Stamp authoritative slot byte to prevent spoofing and relay immediately!
    buf[1] = client.slot;
    client.lastStateAt = Date.now();
    broadcastState(client.room, buf, client);
  }
}

// ---------------------------------------------------------------------------
// HTTP Static Server (serves WebGL build + /api/status) + WebSocket Upgrade
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.json': 'application/json',
  '.data': 'application/octet-stream',
  '.glb': 'model/gltf-binary',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, players: clients.size, maxPerRoom: MAX_PLAYERS, udpPort: UDP_PORT, lanIp: getLanIp(), ts: Date.now() }));
    return;
  }
  if (!fs.existsSync(WEBGL_DIR)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<html><body style="font-family:sans-serif;background:#0e1522;color:#eee;padding:40px">
      <h2>Solstice Drift — Multiplayer Server Running</h2>
      <p>WebSocket: <code>ws://${getLanIp()}:${PORT}</code> &nbsp;|&nbsp; UDP Relay: <code>${UDP_PORT}</code></p>
      <p>Active rooms: <b>${rooms.size}</b> &nbsp;|&nbsp; Connected players: <b>${clients.size}</b> (max ${MAX_PLAYERS}/room)</p>
      <p>Build WebGL into <code>unity_solstice_drift/BuildWebGL</code> to host the browser client right here!</p>
    </body></html>`);
    return;
  }
  let filePath = path.join(WEBGL_DIR, urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath));
  if (!filePath.startsWith(WEBGL_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    if (fs.existsSync(filePath + '.gz')) filePath += '.gz';
    else { res.writeHead(404); res.end('Not found'); return; }
  }
  const ext = path.extname(filePath.replace(/\.gz$/i, '')).toLowerCase();
  const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' };
  if (filePath.endsWith('.gz')) headers['Content-Encoding'] = 'gzip';
  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.setNoDelay(true); // Critical for minimum latency!
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  const client = { socket, room: null, slot: 0, name: 'Player', veh: 'truck', platform: 'PC', pingMs: 0, cp: 0, score: 0, finished: false, finishMs: 0, closed: false, udpAddr: null, udpPort: 0, udpToken: 0 };
  clients.add(client);

  let rx = Buffer.alloc(0);
  let fragOp = 0;
  let fragBufs = [];

  const cleanup = () => {
    if (client.closed) return;
    client.closed = true;
    leaveRoom(client);
    clients.delete(client);
    try { socket.destroy(); } catch (_) {}
  };

  socket.on('data', (chunk) => {
    rx = rx.length === 0 ? chunk : Buffer.concat([rx, chunk]);
    while (rx.length >= 2) {
      const b0 = rx[0], b1 = rx[1];
      const fin = (b0 & 0x80) !== 0;
      const op = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (rx.length < 4) break;
        len = rx.readUInt16BE(2); off = 4;
      } else if (len === 127) {
        if (rx.length < 10) break;
        len = Number(rx.readBigUInt64BE(2)); off = 10;
      }
      if (len > 1024 * 64) { cleanup(); return; } // guard against abusive frames
      const maskLen = masked ? 4 : 0;
      if (rx.length < off + maskLen + len) break;

      const payload = Buffer.allocUnsafe(len);
      if (masked) {
        const m0 = rx[off], m1 = rx[off + 1], m2 = rx[off + 2], m3 = rx[off + 3];
        const s = off + 4;
        for (let i = 0; i < len; i++) payload[i] = rx[s + i] ^ (i & 3 ? (i & 1 ? ((i & 2) ? m3 : m1) : m2) : m0);
      } else {
        rx.copy(payload, 0, off, off + len);
      }
      rx = rx.subarray(off + maskLen + len);

      if (op === 0x08) { cleanup(); return; }         // Close
      if (op === 0x09) { socket.write(encodeWsFrame(payload, 0x0A)); continue; } // Ping -> Pong
      if (op === 0x0A) continue;                       // Pong

      let fullPayload = payload;
      let fullOp = op;
      if (op === 0x00 || !fin) {
        if (op !== 0x00) { fragOp = op; fragBufs = []; }
        fragBufs.push(payload);
        if (!fin) continue;
        fullPayload = Buffer.concat(fragBufs);
        fullOp = fragOp;
        fragBufs = [];
      }

      if (fullOp === 0x02) {
        handleBinaryMsg(client, fullPayload);
      } else if (fullOp === 0x01) {
        try { handleJsonMsg(client, JSON.parse(fullPayload.toString('utf8'))); } catch (_) {}
      }
    }
  });

  socket.on('close', cleanup);
  socket.on('error', cleanup);
});

// ---------------------------------------------------------------------------
// Ultra-Low-Latency UDP Fast-Path Relay (bridges seamlessly with WebSocket!)
// ---------------------------------------------------------------------------
let udpSocket = null;
try {
  udpSocket = dgram.createSocket('udp4');
  udpSocket.on('message', (msg, rinfo) => {
    if (msg.length < 1) return;
    const key = `${rinfo.address}:${rinfo.port}`;
    if (msg[0] === PKT_HELLO_UDP && msg.length >= 10) {
      const slot = msg[1];
      const code = msg.toString('ascii', 2, 8).trim().toUpperCase();
      const token = msg.readUInt16LE(8);
      const room = rooms.get(code);
      if (!room) return;
      for (const c of room.clients) {
        if (c.slot === slot && c.udpToken === token) {
          if (c.udpKey && c.udpKey !== key) udpClients.delete(c.udpKey);
          c.udpAddr = rinfo.address;
          c.udpPort = rinfo.port;
          c.udpKey = key;
          udpClients.set(key, c);
          return;
        }
      }
      return;
    }
    const client = udpClients.get(key);
    if (client) handleBinaryMsg(client, msg);
  });
  udpSocket.on('error', (err) => console.warn('[UDP] warning:', err.message));
  udpSocket.bind(UDP_PORT, '0.0.0.0');
} catch (err) {
  console.warn('[UDP] disabled:', err.message);
}

server.listen(PORT, '0.0.0.0', () => {
  const ip = getLanIp();
  console.log('==========================================================');
  console.log('  SOLSTICE DRIFT — 10-PLAYER CROSS-PLATFORM ROOM SERVER   ');
  console.log('==========================================================');
  console.log(`  Local WebSocket (PC/Mobile/Web): ws://${ip}:${PORT}`);
  console.log(`  Browser Web Client URL:          http://${ip}:${PORT}/`);
  console.log(`  UDP Low-Latency Fast-Path Port:  ${UDP_PORT}`);
  console.log('  Max Players per Room:            10');
  console.log('==========================================================');
});
