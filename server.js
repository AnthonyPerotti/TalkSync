// TalkSync — servidor do intercomunicador na rede local.
// Serve o site por HTTPS (o celular só libera o microfone em conexão segura)
// e faz a sinalização WebRTC por WebSocket. O áudio vai direto entre os aparelhos.

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

// portas altas e pouco usadas, para não brigar com outros programas
const HTTPS_PORT = Number(process.env.PORT || 41443);
const HTTP_PORT = Number(process.env.HTTP_PORT || 41080);
const VERSION = require('./package.json').version;

// Rodando como TalkSync.exe (Node "single executable")? Então o site vem
// embutido no executável e a pasta certs fica ao lado do .exe.
const sea = (() => {
  try {
    const s = require('node:sea');
    return s.isSea() ? s : null;
  } catch {
    return null;
  }
})();
const BASE_DIR = sea ? path.dirname(process.execPath) : __dirname;
const PUBLIC_DIR = path.join(__dirname, 'public');
const CERT_DIR = path.join(BASE_DIR, 'certs');

// Erro fatal: mostra a mensagem e mantém a janela aberta (duplo clique no .exe)
function fatal(message) {
  console.error('\n' + message + '\n');
  if (sea && process.stdin.isTTY) {
    console.error('Pressione Enter para fechar.');
    process.stdin.resume();
    process.stdin.once('data', () => process.exit(1));
  } else {
    process.exit(1);
  }
}
process.on('uncaughtException', (e) => fatal('Erro inesperado: ' + (e && e.stack ? e.stack : e)));

// ---------- utilidades ----------

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  // redes domésticas/empresariais comuns primeiro (192.168.x, 10.x)
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b));
}

function loadOrCreateCert() {
  const keyFile = path.join(CERT_DIR, 'key.pem');
  const certFile = path.join(CERT_DIR, 'cert.pem');
  if (fs.existsSync(keyFile) && fs.existsSync(certFile)) {
    return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
  }
  const selfsigned = require('selfsigned');
  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 7, ip: '127.0.0.1' },
    ...lanAddresses().map((ip) => ({ type: 7, ip })),
  ];
  const pems = selfsigned.generate([{ name: 'commonName', value: 'TalkSync' }], {
    days: 3650,
    keySize: 2048,
    algorithm: 'sha256',
    extensions: [{ name: 'subjectAltName', altNames }],
  });
  try {
    fs.mkdirSync(CERT_DIR, { recursive: true });
    fs.writeFileSync(keyFile, pems.private);
    fs.writeFileSync(certFile, pems.cert);
    console.log('  Certificado criado em ' + CERT_DIR);
  } catch (e) {
    // pasta sem permissão de escrita: funciona igual, mas o aviso de certificado volta a cada execução
    console.warn(`  Aviso: não deu para salvar o certificado em ${CERT_DIR} (${e.code}).`);
  }
  return { key: pems.private, cert: pems.cert };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

function serveStatic(req, res) {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'https://x').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (urlPath === '/') urlPath = '/index.html';
  if (sea) {
    let data;
    try {
      data = Buffer.from(sea.getAsset('public' + urlPath.replace(/\\/g, '/')));
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Não encontrado');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(urlPath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
    return;
  }
  const file = path.normalize(path.join(PUBLIC_DIR, urlPath));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Não encontrado');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

// ---------- estado: clientes e salas ----------

/** @type {Map<string, {id:string, ws:any, name:string, muted:boolean, roomId:string|null}>} */
const clients = new Map();
/** @type {Map<string, {id:string, name:string, members:Set<string>}>} */
const rooms = new Map(); // começa vazio: nenhuma sala criada

const cleanText = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

function send(client, msg) {
  if (client && client.ws.readyState === 1) client.ws.send(JSON.stringify(msg));
}

function publicPeer(c) {
  return { id: c.id, name: c.name, muted: c.muted };
}

function roomsSnapshot() {
  return [...rooms.values()].map((r) => ({
    id: r.id,
    name: r.name,
    members: [...r.members].map((id) => clients.get(id)).filter(Boolean).map(publicPeer),
  }));
}

function broadcastRooms() {
  const msg = { t: 'rooms', rooms: roomsSnapshot() };
  for (const c of clients.values()) if (c.name) send(c, msg);
}

function toRoom(roomId, msg, exceptId) {
  const room = rooms.get(roomId);
  if (!room) return;
  for (const id of room.members) if (id !== exceptId) send(clients.get(id), msg);
}

function leaveRoom(c) {
  if (!c.roomId) return;
  const room = rooms.get(c.roomId);
  c.roomId = null;
  if (!room) return;
  room.members.delete(c.id);
  toRoom(room.id, { t: 'peer-left', id: c.id });
}

function handle(c, msg) {
  switch (msg.t) {
    case 'hello':
    case 'rename': {
      const name = cleanText(msg.name, 32);
      if (!name) return send(c, { t: 'error', message: 'Escolha um nome.' });
      c.name = name;
      if (typeof msg.muted === 'boolean') c.muted = msg.muted;
      if (c.roomId) toRoom(c.roomId, { t: 'peer-updated', peer: publicPeer(c) }, c.id);
      broadcastRooms();
      break;
    }
    case 'create-room': {
      const name = cleanText(msg.name, 40);
      if (!name) return send(c, { t: 'error', message: 'Dê um nome para a sala.' });
      const exists = [...rooms.values()].some((r) => r.name.toLowerCase() === name.toLowerCase());
      if (exists) return send(c, { t: 'error', message: `Já existe uma sala chamada "${name}".` });
      if (rooms.size >= 100) return send(c, { t: 'error', message: 'Limite de salas atingido.' });
      const room = { id: crypto.randomUUID(), name, members: new Set() };
      rooms.set(room.id, room);
      broadcastRooms();
      break;
    }
    case 'delete-room': {
      const room = rooms.get(msg.roomId);
      if (!room) return;
      if (room.members.size > 0) return send(c, { t: 'error', message: 'Só dá para excluir uma sala vazia.' });
      rooms.delete(room.id);
      broadcastRooms();
      break;
    }
    case 'join': {
      if (!c.name) return;
      const room = rooms.get(msg.roomId);
      if (!room) return send(c, { t: 'error', message: 'Essa sala não existe mais.' });
      if (c.roomId === room.id) return;
      leaveRoom(c);
      const peers = [...room.members].map((id) => clients.get(id)).filter(Boolean).map(publicPeer);
      room.members.add(c.id);
      c.roomId = room.id;
      send(c, { t: 'joined', roomId: room.id, peers });
      toRoom(room.id, { t: 'peer-joined', peer: publicPeer(c) }, c.id);
      broadcastRooms();
      break;
    }
    case 'leave': {
      leaveRoom(c);
      broadcastRooms();
      break;
    }
    case 'state': {
      c.muted = !!msg.muted;
      if (c.roomId) toRoom(c.roomId, { t: 'peer-updated', peer: publicPeer(c) }, c.id);
      broadcastRooms();
      break;
    }
    case 'signal': {
      const target = clients.get(msg.to);
      // só repassa entre pessoas da mesma sala
      if (target && c.roomId && target.roomId === c.roomId) {
        send(target, { t: 'signal', from: c.id, data: msg.data });
      }
      break;
    }
    case 'ping':
      send(c, { t: 'pong' });
      break;
  }
}

// ---------- servidores ----------

const { key, cert } = loadOrCreateCert();
const httpsServer = https.createServer({ key, cert }, serveStatic);

// HTTP: em "localhost" serve o app direto (o navegador já trata localhost como
// seguro, então o microfone funciona sem aviso de certificado). Vindo de outro
// aparelho da rede, redireciona para o HTTPS.
const isLocalHost = (req) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host || '');
const httpServer = http.createServer((req, res) => {
  if (isLocalHost(req)) return serveStatic(req, res);
  const host = (req.headers.host || 'localhost').replace(/:\d+$/, '');
  res.writeHead(301, { Location: `https://${host}:${HTTPS_PORT}${req.url}` }).end();
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
function onUpgrade(req, socket, head) {
  const pathname = (req.url || '').split('?')[0];
  if (pathname !== '/ws') return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
}
httpsServer.on('upgrade', onUpgrade);
httpServer.on('upgrade', (req, socket, head) => (isLocalHost(req) ? onUpgrade(req, socket, head) : socket.destroy()));

wss.on('connection', (ws) => {
  const c = { id: crypto.randomUUID(), ws, name: '', muted: false, roomId: null, alive: true };
  clients.set(c.id, c);
  send(c, { t: 'welcome', id: c.id, version: VERSION });

  ws.on('pong', () => (c.alive = true));
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg && typeof msg.t === 'string') handle(c, msg);
  });
  ws.on('close', () => {
    leaveRoom(c);
    clients.delete(c.id);
    broadcastRooms();
  });
});

// derruba conexões mortas (celular que perdeu o Wi-Fi, aba fechada à força)
setInterval(() => {
  for (const c of clients.values()) {
    if (!c.alive) {
      c.ws.terminate();
      continue;
    }
    c.alive = false;
    c.ws.ping();
  }
}, 15000);

function openBrowser(url) {
  if (process.env.TALKSYNC_NO_BROWSER) return;
  const { exec } = require('child_process');
  const cmd =
    process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

httpsServer.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    fatal(`A porta ${HTTPS_PORT} já está em uso. O TalkSync já está aberto em outra janela?`);
  } else {
    fatal(`Não foi possível iniciar o servidor: ${e.message}`);
  }
});

httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
  if (process.platform === 'win32') process.title = 'TalkSync — servidor';
  console.log('\n  ===============================================');
  console.log(`   TalkSync v${VERSION} rodando! Deixe esta janela aberta.`);
  console.log('   Para desligar, feche a janela.');
  console.log('  ===============================================\n');
  console.log('  Abra no celular ou em outro PC da mesma rede:');
  for (const ip of lanAddresses()) console.log(`    https://${ip}:${HTTPS_PORT}`);
  console.log('\n  No primeiro acesso o navegador avisa que o certificado não é confiável:');
  console.log('  clique em "Avançado" > "Continuar" (é o certificado deste próprio servidor).\n');

  httpServer
    .on('error', (e) => {
      console.warn(`  Aviso: porta ${HTTP_PORT} indisponível (${e.code}). Neste PC use https://localhost:${HTTPS_PORT}\n`);
      if (sea) openBrowser(`https://localhost:${HTTPS_PORT}`);
    })
    .listen(HTTP_PORT, '0.0.0.0', () => {
      console.log(`  Neste PC: http://localhost:${HTTP_PORT}\n`);
      if (sea) openBrowser(`http://localhost:${HTTP_PORT}`);
    });
});
