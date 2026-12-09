// TalkSync — servidor do intercomunicador na rede local.
// Serve o site por HTTPS (o celular só libera o microfone em conexão segura)
// e faz a sinalização WebRTC por WebSocket. O áudio vai direto entre os aparelhos.

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const os = require('os');
const crypto = require('crypto');
const net = require('net');
const { WebSocketServer } = require('ws');

const VERSION = require('./package.json').version;

// Nome na rede local: https://talksync.local (anunciado por mDNS)
const HOST_LABEL = (process.env.TALKSYNC_HOST || 'talksync').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'talksync';
const MDNS_NAME = HOST_LABEL + '.local';

// Porta principal: 443 (padrão do HTTPS, dispensa ":porta" no endereço); se estiver
// ocupada, 41443. Ela aceita HTTPS e HTTP na mesma porta.
const MAIN_PORTS = process.env.PORT ? [Number(process.env.PORT)] : [443, 41443];
// Porta 80: só para quem digitar sem "https://" (redireciona). Opcional.
const REDIRECT_PORT = Number(process.env.HTTP_PORT || 80);
let PORT = null; // definida ao iniciar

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

function lanInterfaces() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a);
    }
  }
  // redes domésticas/empresariais comuns primeiro (192.168.x, 10.x)
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : 2);
  return out.sort((a, b) => rank(a.address) - rank(b.address));
}
const lanAddresses = () => lanInterfaces().map((a) => a.address);

const ipToInt = (ip) => ip.split('.').reduce((n, p) => (n << 8) + Number(p), 0) >>> 0;
// endereço deste PC que está na mesma rede de quem perguntou (ex.: o celular no Wi-Fi)
function addressesFor(remoteIp) {
  const all = lanInterfaces();
  if (remoteIp && net.isIPv4(remoteIp)) {
    const r = ipToInt(remoteIp);
    const same = all.filter((a) => (ipToInt(a.address) & ipToInt(a.netmask)) === (r & ipToInt(a.netmask)));
    if (same.length) return same.map((a) => a.address);
  }
  return all.map((a) => a.address);
}

const portSuffix = () => (PORT === 443 ? '' : ':' + PORT);
const nameUrl = () => `https://${MDNS_NAME}${portSuffix()}`;
const ipUrl = () => `https://${lanAddresses()[0] || 'localhost'}${portSuffix()}`;

function loadOrCreateCert() {
  const keyFile = path.join(CERT_DIR, 'key.pem');
  const certFile = path.join(CERT_DIR, 'cert.pem');
  if (fs.existsSync(keyFile) && fs.existsSync(certFile)) {
    const pair = { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
    // certificado antigo, sem o nome talksync.local? gera outro
    try {
      if ((new crypto.X509Certificate(pair.cert).subjectAltName || '').includes('DNS:' + MDNS_NAME)) return pair;
    } catch {
      /* arquivo inválido: gera outro */
    }
  }
  const selfsigned = require('selfsigned');
  const altNames = [
    { type: 2, value: MDNS_NAME },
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

// Quem perde a conexão com o servidor (Wi-Fi oscilando, celular com a tela
// apagada) continua na sala por este tempo. Se voltar dentro do prazo, retoma a
// mesma sessão e o áudio, que vai direto entre os aparelhos, nem é interrompido.
const GRACE_MS = 3 * 60 * 1000;
const MAX_QUEUE = 300; // mensagens de sinalização guardadas para quem está sem conexão

/** @type {Map<string, {id:string, token:string, ws:any, name:string, muted:boolean, roomId:string|null, queue:any[], graceTimer:any}>} */
const clients = new Map();
/** @type {Map<string, {id:string, name:string, members:Set<string>}>} */
const rooms = new Map(); // começa vazio: nenhuma sala criada

const cleanText = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

function send(client, msg) {
  if (!client) return;
  if (client.ws && client.ws.readyState === 1) {
    client.ws.send(JSON.stringify(msg));
  } else if (msg.t === 'signal') {
    // sem conexão agora: guarda e entrega quando ele voltar
    client.queue.push(msg);
    if (client.queue.length > MAX_QUEUE) client.queue.shift();
  }
}

function publicPeer(c) {
  return { id: c.id, name: c.name, muted: c.muted, offline: !c.ws };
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
    case 'bye': // fechou a aba de propósito: sai na hora, sem esperar o prazo
      removeClient(c);
      break;
  }
}

function removeClient(c) {
  clearTimeout(c.graceTimer);
  if (!clients.has(c.id)) return;
  leaveRoom(c);
  clients.delete(c.id);
  broadcastRooms();
}

// avisa a sala que a pessoa ficou sem conexão com o servidor (ou voltou)
function announceState(c) {
  if (c.roomId) toRoom(c.roomId, { t: 'peer-updated', peer: publicPeer(c) }, c.id);
  broadcastRooms();
}

// ---------- servidores ----------

// /info e /qr.svg: endereço para convidar outras pessoas (usados pelo site)
let qrSvg = null;
function handleRequest(req, res) {
  const p = (req.url || '').split('?')[0];
  if (p === '/info') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify({ app: 'talksync', version: VERSION, nameUrl: nameUrl(), ipUrl: ipUrl(), mdns: mdnsOn }));
    return;
  }
  if (p === '/qr.svg') {
    if (!qrSvg) {
      res.writeHead(503).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-cache' });
    res.end(qrSvg);
    return;
  }
  serveStatic(req, res);
}

const { key, cert } = loadOrCreateCert();
const httpsServer = https.createServer({ key, cert }, handleRequest);

// HTTP: em "localhost" serve o app direto (o navegador já trata localhost como
// seguro, então o microfone funciona sem aviso de certificado). Vindo de outro
// aparelho da rede, redireciona para o HTTPS.
const isLocalHost = (req) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host || '');
const httpServer = http.createServer((req, res) => {
  if (isLocalHost(req)) return handleRequest(req, res);
  const host = (req.headers.host || MDNS_NAME).replace(/:\d+$/, '');
  res.writeHead(301, { Location: `https://${host}${portSuffix()}${req.url}` }).end();
});

// Uma porta, dois protocolos: olha o primeiro byte da conexão.
// 0x16 = início de um "handshake" TLS (HTTPS); qualquer outra coisa = HTTP.
function createSniffer() {
  return net.createServer((socket) => {
    socket.on('error', () => {});
    socket.setTimeout(15000, () => socket.destroy());
    socket.once('data', (buf) => {
      socket.setTimeout(0);
      socket.pause();
      socket.unshift(buf);
      (buf[0] === 0x16 ? httpsServer : httpServer).emit('connection', socket);
      process.nextTick(() => socket.resume());
    });
  });
}

const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
function onUpgrade(req, socket, head) {
  const pathname = (req.url || '').split('?')[0];
  if (pathname !== '/ws') return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
}
httpsServer.on('upgrade', onUpgrade);
httpServer.on('upgrade', (req, socket, head) => (isLocalHost(req) ? onUpgrade(req, socket, head) : socket.destroy()));

const safeEqual = (a, b) =>
  typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

wss.on('connection', (ws, req) => {
  ws.alive = true;
  ws.on('pong', () => (ws.alive = true));

  // voltando de uma queda? (/ws?resume=<id>&token=<token>)
  const q = new URL(req.url || '/', 'https://x').searchParams;
  let c = clients.get(q.get('resume') || '');
  const resumed = !!c && safeEqual(q.get('token'), c.token);
  if (resumed) {
    clearTimeout(c.graceTimer);
    const old = c.ws;
    c.ws = ws;
    if (old) old.terminate(); // a conexão antiga ainda não tinha sido dada como morta
    const room = c.roomId && rooms.get(c.roomId);
    const peers = room ? [...room.members].filter((id) => id !== c.id).map((id) => clients.get(id)).filter(Boolean).map(publicPeer) : [];
    send(c, { t: 'welcome', id: c.id, token: c.token, version: VERSION, resumed: true, roomId: c.roomId, peers });
    for (const msg of c.queue.splice(0)) send(c, msg);
    if (c.name) announceState(c);
  } else {
    c = { id: crypto.randomUUID(), token: crypto.randomBytes(18).toString('base64url'), ws, name: '', muted: false, roomId: null, queue: [], graceTimer: null };
    clients.set(c.id, c);
    send(c, { t: 'welcome', id: c.id, token: c.token, version: VERSION, resumed: false });
  }

  ws.on('message', (raw) => {
    if (c.ws !== ws) return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg && typeof msg.t === 'string') handle(c, msg);
  });
  ws.on('close', () => {
    if (c.ws !== ws) return; // já foi substituída por uma conexão nova
    c.ws = null;
    if (!clients.has(c.id)) return;
    if (!c.name) return removeClient(c); // nem chegou a entrar
    // fica na sala por um tempo, esperando a pessoa voltar
    announceState(c);
    c.graceTimer = setTimeout(() => removeClient(c), GRACE_MS);
  });
});

// detecta conexões mortas (celular que perdeu o Wi-Fi, aba fechada à força)
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) {
      ws.terminate();
      continue;
    }
    ws.alive = false;
    ws.ping();
  }
}, 10000);

function openBrowser(url) {
  if (process.env.TALKSYNC_NO_BROWSER) return;
  const { exec } = require('child_process');
  const cmd =
    process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

function listenOn(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (e) => {
      server.off('listening', onListening);
      reject(e);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '0.0.0.0');
  });
}

// já tem um TalkSync respondendo nesta porta?
function isTalkSyncOn(port) {
  return new Promise((resolve) => {
    const req = https.get(
      { host: '127.0.0.1', port, path: '/info', rejectUnauthorized: false, timeout: 1500 },
      (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => {
          try {
            resolve(JSON.parse(body).app === 'talksync');
          } catch {
            resolve(false);
          }
        });
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => req.destroy());
  });
}

// ---------- mDNS: responde "talksync.local" com o IP deste PC ----------

let mdnsOn = false;
function startMdns() {
  let mdns;
  try {
    mdns = require('multicast-dns')({ reuseAddr: true, loopback: true });
  } catch (e) {
    console.warn(`  Aviso: não deu para anunciar ${MDNS_NAME} (${e.message}).`);
    return;
  }
  mdns.on('error', (e) => {
    if (mdnsOn) console.warn(`  Aviso: falha no anúncio ${MDNS_NAME} (${e.code || e.message}).`);
    mdnsOn = false;
  });
  mdns.on('ready', () => (mdnsOn = true));
  mdns.on('query', (query, rinfo) => {
    const asked = query.questions.some(
      (q) => q.name.toLowerCase() === MDNS_NAME && (q.type === 'A' || q.type === 'ANY')
    );
    if (!asked) return;
    const answers = addressesFor(rinfo.address).map((ip) => ({
      name: MDNS_NAME,
      type: 'A',
      ttl: 120,
      flush: true,
      data: ip,
    }));
    if (!answers.length) return;
    mdns.respond({ answers }); // para a rede toda (multicast)
    mdns.respond({ answers }, { port: rinfo.port, address: rinfo.address }); // e direto para quem perguntou
  });
  mdnsOn = true;
}

// QR code em texto para a janela preta: blocos claros = fundo, espaços = módulos escuros.
// Usa meio-blocos (▀ ▄ █) para caber duas linhas do QR em cada linha do terminal.
function terminalQr(modules) {
  const size = modules.size;
  const quiet = 2;
  const dark = (x, y) => x >= 0 && y >= 0 && x < size && y < size && modules.get(y, x);
  const lines = [];
  for (let y = -quiet; y < size + quiet; y += 2) {
    let line = '';
    for (let x = -quiet; x < size + quiet; x++) {
      const top = !dark(x, y);
      const bottom = !dark(x, y + 1);
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
    }
    lines.push('    ' + line);
  }
  return lines.join('\n') + '\n';
}

// ---------- inicialização ----------

async function main() {
  // porta principal
  const mainServer = createSniffer();
  for (const port of MAIN_PORTS) {
    try {
      await listenOn(mainServer, port);
      PORT = port;
      break;
    } catch (e) {
      if (e.code === 'EADDRINUSE' && (await isTalkSyncOn(port))) {
        return fatal('O TalkSync já está aberto em outra janela.');
      }
      if (port === MAIN_PORTS[MAIN_PORTS.length - 1]) {
        return fatal(`Não foi possível usar a porta ${port}: ${e.code || e.message}`);
      }
    }
  }

  // porta 80 (opcional): quem digitar só "talksync.local" cai aqui e é levado ao HTTPS
  let localUrl = `http://localhost${portSuffix() || ':443'}`;
  if (REDIRECT_PORT && REDIRECT_PORT !== PORT) {
    try {
      await listenOn(createSniffer(), REDIRECT_PORT);
      localUrl = REDIRECT_PORT === 80 ? 'http://localhost' : `http://localhost:${REDIRECT_PORT}`;
    } catch {
      /* porta 80 ocupada: tudo bem, é só um atalho */
    }
  }

  startMdns();

  let qrText = '';
  try {
    const QRCode = require('qrcode');
    qrSvg = await QRCode.toString(ipUrl(), { type: 'svg', margin: 2, color: { dark: '#0E1013', light: '#FFFFFF' } });
    qrText = terminalQr(QRCode.create(ipUrl(), { errorCorrectionLevel: 'L' }).modules);
  } catch {
    /* sem QR code: segue sem */
  }

  if (process.platform === 'win32') process.title = 'TalkSync — servidor';
  console.log('\n  ===============================================');
  console.log(`   TalkSync v${VERSION} rodando! Deixe esta janela aberta.`);
  console.log('   Para desligar, feche a janela.');
  console.log('  ===============================================\n');
  console.log('  No celular ou em outro PC da mesma rede, digite:\n');
  console.log(`      ${nameUrl()}\n`);
  if (qrText) {
    console.log('  ou aponte a câmera do celular para o QR code:\n');
    console.log(qrText);
  }
  console.log(`  Se "${MDNS_NAME}" não abrir (alguns Android antigos), use: ${ipUrl()}`);
  console.log(`  Neste PC: ${localUrl}\n`);
  console.log('  No primeiro acesso o navegador avisa que o certificado não é confiável:');
  console.log('  clique em "Avançado" > "Continuar" (é o certificado deste próprio servidor).\n');

  if (sea) openBrowser(localUrl);
}

main().catch((e) => fatal('Não foi possível iniciar o servidor: ' + (e && e.message ? e.message : e)));
