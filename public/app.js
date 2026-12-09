// TalkSync — cliente do intercomunicador.
// Telas: entrada (nome + dispositivos) → salas → dentro da sala.
// Áudio: WebRTC em malha (cada pessoa conecta direto com as outras da sala).
'use strict';

const $ = (id) => document.getElementById(id);
const store = {
  get: (k, d) => { try { const v = localStorage.getItem('talksync.' + k); return v === null ? d : v; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem('talksync.' + k, v); } catch { /* sem localStorage */ } },
};

const ICON_MIC = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v4"/></svg>';
const ICON_MIC_OFF = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v4M3 3l18 18"/></svg>';
const ICON_SPK = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/></svg>';
const ICON_USERS = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg>';

const canPickOutput = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
const SPEAK_THRESHOLD = 0.035;

const S = {
  ws: null,
  myId: null,
  token: null, // para retomar a sessão depois de uma queda
  connected: false,
  screen: 'login',
  editingProfile: false,
  name: store.get('name', ''),
  micId: store.get('mic', ''),
  spkId: store.get('spk', ''),
  mode: store.get('mode', 'open'), // 'open' | 'ptt'
  selfMuted: false,
  pttDown: false,
  rooms: [],
  roomId: null,
  wantRoomId: null, // sala para voltar depois de reconectar
  localStream: null,
  localAnalyser: null,
  audioCtx: null,
  peers: new Map(), // id -> peer
  volumes: JSON.parse(store.get('volumes', '{}')),
  wakeLock: null,
};

// ================= utilidades de interface =================

let toastTimer;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 3500);
}

function el(tag, attrs = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k === 'html') e.innerHTML = v; // só usado com ícones fixos
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const c of [].concat(children)) if (c) e.append(c);
  return e;
}

function showScreen(name) {
  S.screen = name;
  $('screenLogin').hidden = name !== 'login';
  $('screenLobby').hidden = name !== 'lobby';
  $('screenRoom').hidden = name !== 'room';
  window.scrollTo(0, 0);
}

function audioCtx() {
  if (!S.audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    S.audioCtx = new AC();
  }
  if (S.audioCtx.state === 'suspended') S.audioCtx.resume().catch(() => {});
  return S.audioCtx;
}

function makeAnalyser(stream) {
  try {
    const ctx = audioCtx();
    const src = ctx.createMediaStreamSource(stream);
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    src.connect(an);
    return { an, src, buf: new Float32Array(an.fftSize) };
  } catch {
    return null;
  }
}

function levelOf(a) {
  if (!a) return 0;
  a.an.getFloatTimeDomainData(a.buf);
  let sum = 0;
  for (let i = 0; i < a.buf.length; i++) sum += a.buf[i] * a.buf[i];
  return Math.sqrt(sum / a.buf.length);
}

// ================= dispositivos de áudio =================

async function openMic(deviceId) {
  const constraints = {
    audio: {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  };
  try {
    return await navigator.mediaDevices.getUserMedia(constraints);
  } catch (e) {
    if (deviceId && (e.name === 'OverconstrainedError' || e.name === 'NotFoundError')) {
      return navigator.mediaDevices.getUserMedia({ audio: true }); // aparelho sumiu: usa o padrão
    }
    throw e;
  }
}

async function setMicrophone(deviceId) {
  const warn = $('micWarning');
  let stream;
  try {
    stream = await openMic(deviceId);
    warn.hidden = true;
  } catch (e) {
    warn.hidden = false;
    warn.textContent = e.name === 'NotAllowedError'
      ? 'O acesso ao microfone foi bloqueado. Libere o microfone nas permissões do site (ícone ao lado do endereço) e recarregue a página. Você ainda pode entrar só para ouvir.'
      : 'Não foi possível abrir o microfone (' + e.name + '). Você ainda pode entrar só para ouvir.';
    await refreshDevices().catch(() => {});
    return;
  }
  const old = S.localStream;
  S.localStream = stream;
  const track = stream.getAudioTracks()[0];
  // o sistema tomou o microfone (ligação telefônica, outro app, iPhone bloqueado)?
  // reabre sozinho assim que der
  if (track) track.addEventListener('ended', () => { if (S.localStream === stream) reopenMicSoon(); });
  const settingsId = track && track.getSettings ? track.getSettings().deviceId : '';
  S.micId = deviceId || settingsId || '';
  if (S.micId) store.set('mic', S.micId);
  if (S.localAnalyser) S.localAnalyser.src.disconnect();
  S.localAnalyser = makeAnalyser(stream);
  applyTrackState();
  // troca o microfone nas conexões que já existem, sem renegociar
  for (const p of S.peers.values()) {
    const sender = p.pc.getSenders().find((s) => s.track && s.track.kind === 'audio');
    if (sender && track) sender.replaceTrack(track).catch(() => {});
  }
  if (old) old.getTracks().forEach((t) => t.stop());
  await refreshDevices();
}

let reopenTimer = null;
function reopenMicSoon() {
  clearTimeout(reopenTimer);
  reopenTimer = setTimeout(async () => {
    const t = S.localStream && S.localStream.getAudioTracks()[0];
    if (t && t.readyState === 'live') return;
    await setMicrophone(S.micId);
    const t2 = S.localStream && S.localStream.getAudioTracks()[0];
    if (!t2 || t2.readyState !== 'live') reopenMicSoon(); // ainda ocupado: tenta de novo
  }, 1500);
}

async function refreshDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  const devices = await navigator.mediaDevices.enumerateDevices();
  const mics = devices.filter((d) => d.kind === 'audioinput');
  const spks = devices.filter((d) => d.kind === 'audiooutput');
  fillSelect([$('micSelect'), $('micSelect2')], mics, S.micId, 'Microfone');
  if (canPickOutput && spks.length) {
    if (S.spkId && !spks.some((d) => d.deviceId === S.spkId)) S.spkId = '';
    fillSelect([$('spkSelect'), $('spkSelect2')], spks, S.spkId || 'default', 'Saída');
  }
}

function fillSelect(selects, devices, current, fallback) {
  for (const sel of selects) {
    sel.replaceChildren();
    devices.forEach((d, i) => {
      sel.append(el('option', { value: d.deviceId, text: d.label || `${fallback} ${i + 1}` }));
    });
    if (devices.some((d) => d.deviceId === current)) sel.value = current;
  }
}

async function setOutput(deviceId) {
  S.spkId = deviceId;
  store.set('spk', deviceId);
  $('spkSelect').value = deviceId;
  $('spkSelect2').value = deviceId;
  for (const p of S.peers.values()) {
    if (p.audio && p.audio.setSinkId) p.audio.setSinkId(deviceId).catch(() => {});
  }
}

async function testSound() {
  const ctx = audioCtx();
  const dest = ctx.createMediaStreamDestination();
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  gain.gain.value = 0;
  osc.connect(gain).connect(dest);
  const now = ctx.currentTime;
  [[660, 0], [880, 0.22], [990, 0.44]].forEach(([f, t]) => {
    osc.frequency.setValueAtTime(f, now + t);
    gain.gain.setValueAtTime(0.25, now + t);
    gain.gain.setValueAtTime(0, now + t + 0.18);
  });
  const audio = new Audio();
  audio.srcObject = dest.stream;
  if (canPickOutput && S.spkId) await audio.setSinkId(S.spkId).catch(() => {});
  osc.start();
  audio.play().catch(() => {});
  setTimeout(() => { osc.stop(); audio.srcObject = null; }, 800);
}

// liga/desliga o envio do microfone conforme mudo / aperte-para-falar
function micOpen() {
  return !S.selfMuted && (S.mode === 'open' || S.pttDown);
}
function applyTrackState() {
  if (S.localStream) S.localStream.getAudioTracks().forEach((t) => (t.enabled = micOpen()));
}

// ================= conexão com o servidor =================

// A conexão com o servidor só serve para combinar as ligações. Se ela cair, o
// áudio (que vai direto entre os aparelhos) continua; ao voltar, retomamos a
// mesma sessão com o token que o servidor deu.
let reconnectDelay = 500;
let reconnectTimer = null;
let pingSentAt = 0; // 0 = nenhum ping esperando resposta
let outbox = []; // mensagens feitas sem conexão, enviadas quando ela voltar

function connect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (S.ws && S.ws.readyState <= 1) return; // já conectando ou conectado
  let url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
  if (S.myId && S.token) url += `?resume=${encodeURIComponent(S.myId)}&token=${encodeURIComponent(S.token)}`;
  const ws = new WebSocket(url);
  S.ws = ws;
  pingSentAt = 0;
  if (!S.connected) setConn('wait', 'Conectando…');
  ws.onopen = () => {
    reconnectDelay = 500;
  };
  ws.onmessage = (ev) => {
    pingSentAt = 0; // qualquer mensagem prova que a conexão está viva
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    onMessage(msg);
  };
  ws.onclose = () => connectionLost(ws);
}

function connectionLost(ws) {
  if (ws !== S.ws) return;
  ws.onclose = ws.onmessage = ws.onopen = null;
  S.ws = null;
  S.connected = false;
  setConn('off', S.roomId ? 'Sem conexão com o servidor · o áudio continua, reconectando…' : 'Sem conexão · tentando de novo…');
  for (const p of S.peers.values()) updateTile(p);
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 5000);
}

// Conexão que "morre calada" (Wi-Fi caiu sem avisar): manda ping e, se não
// vier resposta em 8 s, desiste dela e abre outra.
setInterval(() => {
  const ws = S.ws;
  if (!ws || ws.readyState !== 1) return;
  if (pingSentAt && Date.now() - pingSentAt > 8000) {
    try { ws.close(); } catch { /* nada */ }
    connectionLost(ws);
    return;
  }
  if (!pingSentAt) {
    pingSentAt = Date.now();
    ws.send(JSON.stringify({ t: 'ping' }));
  }
}, 4000);

// voltou a rede ou o app voltou para a frente: tenta na hora, sem esperar
function reconnectNow() {
  if (!S.ws) { reconnectDelay = 500; connect(); }
}
window.addEventListener('online', reconnectNow);
window.addEventListener('pageshow', reconnectNow);
// fechou a aba de propósito: avisa para sair da sala na hora
window.addEventListener('pagehide', (e) => { if (!e.persisted) send({ t: 'bye' }); });

function setConn(state, text) {
  $('connDot').className = 'dot' + (state === 'on' ? ' on' : state === 'off' ? ' off' : '');
  $('connText').textContent = text;
}

function send(msg) {
  if (S.connected && S.ws && S.ws.readyState === 1) {
    S.ws.send(JSON.stringify(msg));
  } else if (!['ping', 'join', 'leave', 'hello', 'bye'].includes(msg.t)) {
    outbox.push(msg);
    if (outbox.length > 300) outbox.shift();
  }
}

function onWelcome(msg) {
  if (msg.version) $('version').textContent = 'v' + msg.version;
  S.token = msg.token;
  S.connected = true;
  setConn('on', 'Conectado · ' + location.host);
  if (msg.resumed) {
    // mesma sessão de antes: manda o que ficou pendente e confere a sala
    for (const m of outbox.splice(0)) send(m);
    send({ t: 'state', muted: S.selfMuted });
    syncRoom(msg.roomId, msg.peers || []);
    return;
  }
  // sessão nova (o servidor reiniciou ou ficamos fora tempo demais): começa do zero
  outbox = [];
  S.myId = msg.id;
  if (S.roomId) {
    S.wantRoomId = S.roomId;
    closeAllPeers();
    S.roomId = null;
  }
  if (S.screen !== 'login' && S.name) {
    send({ t: 'hello', name: S.name, muted: S.selfMuted });
    if (S.wantRoomId) send({ t: 'join', roomId: S.wantRoomId });
  }
}

// depois de retomar a sessão: o que o servidor diz x o que temos aqui
function syncRoom(roomId, peers) {
  if (roomId !== S.roomId) {
    if (!S.roomId) { send({ t: 'leave' }); return; } // saímos da sala enquanto estávamos sem conexão
    closeAllPeers(); // estamos em outra sala: entra de novo nela
    S.wantRoomId = S.roomId;
    S.roomId = null;
    send({ t: 'join', roomId: S.wantRoomId });
    return;
  }
  if (!roomId) return;
  const ids = new Set(peers.map((p) => p.id));
  for (const id of [...S.peers.keys()]) if (!ids.has(id)) removePeer(id);
  for (const info of peers) {
    const p = S.peers.get(info.id);
    if (!p) { addPeer(info); continue; }
    p.name = info.name;
    p.remoteMuted = !!info.muted;
    p.offline = !!info.offline;
    updateTile(p);
    checkPeer(p, true);
  }
}

function onMessage(msg) {
  switch (msg.t) {
    case 'welcome':
      onWelcome(msg);
      break;
    case 'rooms':
      S.rooms = msg.rooms;
      renderRooms();
      if (S.wantRoomId && !S.rooms.some((r) => r.id === S.wantRoomId)) {
        S.wantRoomId = null;
        if (S.screen === 'room') { showScreen('lobby'); toast('A sala não existe mais (o servidor reiniciou?).'); }
      }
      break;
    case 'joined':
      S.wantRoomId = null;
      onJoined(msg.roomId, msg.peers);
      break;
    case 'peer-joined':
      if (!S.roomId) break;
      addPeer(msg.peer);
      toast(`${msg.peer.name} entrou na sala`);
      break;
    case 'peer-left': {
      const p = S.peers.get(msg.id);
      if (p) toast(`${p.name} saiu da sala`);
      removePeer(msg.id);
      break;
    }
    case 'peer-updated': {
      const p = S.peers.get(msg.peer.id);
      if (p) {
        p.name = msg.peer.name;
        p.remoteMuted = msg.peer.muted;
        const wasOffline = p.offline;
        p.offline = !!msg.peer.offline;
        updateTile(p);
        if (wasOffline && !p.offline) checkPeer(p, true); // voltou: religa se precisar
      }
      break;
    }
    case 'signal':
      onSignal(msg.from, msg.data);
      break;
    case 'error':
      toast(msg.message);
      break;
  }
}

// ================= WebRTC =================

// Regras para as ligações nunca ficarem presas em "Conectando…":
// - Em cada par, só UM lado faz as ofertas (o de id menor). Assim os dois nunca
//   ligam ao mesmo tempo um para o outro, o que embaralhava a negociação.
// - Os DOIS lados vigiam a ligação. Se ela não conecta ou fica instável, quem
//   faz as ofertas religa; o outro lado pede para ele religar.
// - Se religar não resolver, a ligação é refeita do zero ("geração" nova). As
//   mensagens de uma geração antiga são ignoradas.
const CONNECT_TIMEOUT = 8000; // nunca conectou em 8 s: tenta de novo
const UNSTABLE_TIMEOUT = 3000; // instável por 3 s: tenta religar
const RESTARTS_BEFORE_RESET = 2;

function pcState(pc) {
  if (pc.connectionState) return pc.connectionState;
  const s = pc.iceConnectionState; // navegadores antigos
  return s === 'checking' ? 'connecting' : s === 'completed' ? 'connected' : s;
}

function addPeer(info) {
  if (S.peers.has(info.id)) return S.peers.get(info.id);
  const p = {
    id: info.id,
    name: info.name,
    remoteMuted: !!info.muted,
    offline: !!info.offline,
    offerer: S.myId < info.id,
    gen: 0,
    pc: null,
    audio: null,
    analyser: null,
    pending: [],
    localMuted: false,
    volume: S.volumes[info.name] ?? 100,
    speaking: false,
    state: 'new',
    badSince: Date.now(),
    lastTry: 0,
    lastOfferAt: 0,
    tries: 0,
    tile: null,
  };
  S.peers.set(info.id, p);
  setupPc(p);
  if (p.offerer) makeOffer(p);
  renderTiles();
  return p;
}

function setupPc(p) {
  const pc = new RTCPeerConnection({ iceServers: [] }); // rede local: não precisa de STUN/TURN
  p.pc = pc;
  p.pending = [];
  p.state = 'new';
  const track = S.localStream && S.localStream.getAudioTracks()[0];
  if (track) pc.addTrack(track, S.localStream);
  else if (p.offerer) pc.addTransceiver('audio', { direction: 'recvonly' }); // entrou só para ouvir

  pc.onicecandidate = (e) => {
    if (e.candidate && pc === p.pc) sendSignal(p, { candidate: e.candidate });
  };
  pc.ontrack = (e) => {
    if (pc === p.pc) attachRemote(p, e.streams[0] || new MediaStream([e.track]));
  };
  pc.onconnectionstatechange = pc.oniceconnectionstatechange = () => {
    if (pc !== p.pc) return;
    const st = pcState(pc);
    if (st === p.state) return;
    p.state = st;
    if (st === 'connected') { p.badSince = 0; p.tries = 0; }
    else if (!p.badSince) p.badSince = Date.now();
    updateTile(p);
    if (st === 'failed') checkPeer(p, true);
  };
}

// refaz a ligação do zero, numa geração nova
function rebuildPc(p, gen) {
  try { p.pc.close(); } catch { /* já fechada */ }
  p.gen = gen;
  p.tries = 0;
  p.badSince = Date.now();
  setupPc(p);
  updateTile(p);
}

function sendSignal(p, data) {
  send({ t: 'signal', to: p.id, data: { ...data, gen: p.gen } });
}

async function makeOffer(p, iceRestart = false) {
  const pc = p.pc;
  try {
    // uma oferta anterior ficou sem resposta (mensagem perdida)? descarta
    if (pc.signalingState === 'have-local-offer') await pc.setLocalDescription({ type: 'rollback' });
    if (pc.signalingState !== 'stable' || pc !== p.pc) return;
    const offer = await pc.createOffer({ iceRestart });
    if (pc !== p.pc) return;
    await pc.setLocalDescription(offer);
    p.lastOfferAt = Date.now();
    sendSignal(p, { sdp: pc.localDescription });
  } catch (e) {
    console.warn('oferta falhou', e);
  }
}

// vigia cada ligação e religa a que não estiver bem
function checkPeer(p, now = false) {
  const st = pcState(p.pc);
  if (st !== p.state) { p.state = st; updateTile(p); }
  if (st === 'connected') return;
  if (!S.connected || p.offline) return; // sem como combinar agora: tenta quando a conexão voltar
  const t = Date.now();
  if (!p.badSince) p.badSince = t;
  if (!now) {
    const limit = st === 'new' || st === 'connecting' ? CONNECT_TIMEOUT : UNSTABLE_TIMEOUT;
    if (t - p.badSince < limit) return;
    if (t - p.lastTry < Math.min(3000 + 2000 * p.tries, 10000)) return; // dá tempo para a tentativa anterior
  } else if (t - p.lastTry < 1500) {
    return;
  }
  p.lastTry = t;
  p.tries++;
  if (st === 'closed') p.tries = RESTARTS_BEFORE_RESET + 1; // fechada: só refazendo do zero
  if (p.tries > RESTARTS_BEFORE_RESET) {
    rebuildPc(p, p.gen + 1);
    p.lastTry = t;
  }
  if (p.offerer) makeOffer(p, true);
  else sendSignal(p, { restart: true }); // pede para o outro lado religar
}

setInterval(() => {
  for (const p of S.peers.values()) checkPeer(p);
}, 2000);

async function onSignal(from, data) {
  if (!S.roomId) return;
  let p = S.peers.get(from);
  if (!p) {
    const member = currentRoom()?.members.find((m) => m.id === from);
    p = addPeer({ id: from, name: member ? member.name : '…', muted: member?.muted });
  }
  const gen = data.gen || 0;
  if (gen < p.gen) return; // mensagem de uma ligação que já foi refeita
  if (gen > p.gen) rebuildPc(p, gen); // o outro lado refez a ligação: refaz também
  const pc = p.pc;
  try {
    if (data.restart) {
      // ignora o pedido se acabamos de mandar uma oferta que ainda está a caminho
      if (p.offerer && !(pc.signalingState === 'have-local-offer' && Date.now() - p.lastOfferAt < 3000)) makeOffer(p, true);
    } else if (data.sdp) {
      if (data.sdp.type === 'offer') {
        if (p.offerer) return; // não deveria acontecer: quem oferta é sempre o mesmo lado
        await pc.setRemoteDescription(data.sdp);
        await flushCandidates(p, pc);
        const answer = await pc.createAnswer();
        if (pc !== p.pc) return;
        await pc.setLocalDescription(answer);
        sendSignal(p, { sdp: pc.localDescription });
      } else {
        if (pc.signalingState !== 'have-local-offer') return; // resposta atrasada, já resolvida
        await pc.setRemoteDescription(data.sdp);
        await flushCandidates(p, pc);
      }
    } else if (data.candidate) {
      if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
      else p.pending.push(data.candidate);
    }
  } catch (e) {
    console.warn('sinalização falhou', e);
  }
}

async function flushCandidates(p, pc) {
  for (const c of p.pending.splice(0)) await pc.addIceCandidate(c).catch(() => {});
}

function attachRemote(p, stream) {
  if (!p.audio) {
    p.audio = el('audio', { autoplay: '', playsinline: '' });
    $('audioSink').append(p.audio);
  }
  p.audio.srcObject = stream;
  applyPeerAudio(p);
  if (canPickOutput && S.spkId && p.audio.setSinkId) p.audio.setSinkId(S.spkId).catch(() => {});
  p.audio.play().catch(() => ($('unlockBtn').hidden = false));
  if (p.analyser) p.analyser.src.disconnect();
  p.analyser = makeAnalyser(stream);
}

function applyPeerAudio(p) {
  if (!p.audio) return;
  p.audio.muted = p.localMuted;
  p.audio.volume = Math.max(0, Math.min(1, p.volume / 100));
}

function removePeer(id) {
  const p = S.peers.get(id);
  if (!p) return;
  p.pc.close();
  if (p.analyser) p.analyser.src.disconnect();
  if (p.audio) { p.audio.srcObject = null; p.audio.remove(); }
  S.peers.delete(id);
  renderTiles();
}

function closeAllPeers() {
  for (const id of [...S.peers.keys()]) removePeer(id);
}

// ================= salas =================

function currentRoom() {
  return S.rooms.find((r) => r.id === S.roomId);
}

function renderRooms() {
  const grid = $('roomGrid');
  grid.replaceChildren();
  $('noRooms').hidden = S.rooms.length > 0;
  for (const r of S.rooms) {
    const n = r.members.length;
    const actions = el('div', { class: 'actions' }, [
      el('button', { type: 'button', class: 'btn', text: S.roomId === r.id ? 'Você está aqui' : 'Entrar na sala', onclick: () => joinRoom(r.id) }),
    ]);
    if (n === 0) {
      actions.append(el('button', {
        type: 'button', class: 'btn danger-ghost', text: 'Excluir', 'aria-label': `Excluir a sala ${r.name}`,
        onclick: () => { if (confirm(`Excluir a sala "${r.name}"?`)) send({ t: 'delete-room', roomId: r.id }); },
      }));
    }
    grid.append(el('div', { class: 'card room-card' }, [
      el('div', { class: 'top' }, [
        el('h2', { text: r.name }),
        el('span', { class: 'count', html: ICON_USERS }, [document.createTextNode(n === 1 ? '1 pessoa' : `${n} pessoas`)]),
      ]),
      el('p', { class: 'names', text: n ? r.members.map((m) => m.name).join(', ') : 'Sala vazia' }),
      actions,
    ]));
  }
  if (S.screen === 'room') {
    const room = currentRoom();
    if (room) $('roomName').textContent = room.name;
  }
}

function joinRoom(id) {
  audioCtx();
  if (S.roomId === id) { showScreen('room'); return; }
  if (!S.connected) { toast('Sem conexão com o servidor. Tente de novo em instantes.'); return; }
  send({ t: 'join', roomId: id });
}

function onJoined(roomId, peers) {
  closeAllPeers();
  S.roomId = roomId;
  S.pttDown = false;
  applyTrackState();
  const room = currentRoom();
  $('roomName').textContent = room ? room.name : '';
  $('settingsPanel').hidden = true;
  $('settingsBtn').setAttribute('aria-expanded', 'false');
  showScreen('room');
  renderTiles();
  for (const info of peers) addPeer(info);
  keepAwake(true);
  mediaSession(true);
}

function leaveRoom() {
  send({ t: 'leave' });
  closeAllPeers();
  S.roomId = null;
  S.wantRoomId = null;
  keepAwake(false);
  mediaSession(false);
  showScreen('lobby');
  renderRooms();
}

async function keepAwake(on) {
  try {
    if (on && 'wakeLock' in navigator && !S.wakeLock) {
      S.wakeLock = await navigator.wakeLock.request('screen');
      S.wakeLock.addEventListener('release', () => (S.wakeLock = null));
    } else if (!on && S.wakeLock) {
      await S.wakeLock.release();
      S.wakeLock = null;
    }
  } catch { /* não suportado */ }
}
// Tela desligada / app em segundo plano: a chamada continua (o áudio e o
// microfone seguem ativos). Ao voltar para a frente, conferimos se o sistema
// não pausou nada no caminho e retomamos o que for preciso.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  reconnectNow();
  if (S.screen !== 'room') return;
  keepAwake(true);
  if (S.audioCtx && S.audioCtx.state !== 'running') S.audioCtx.resume().catch(() => {});
  for (const p of S.peers.values()) if (p.audio && p.audio.paused) p.audio.play().catch(() => {});
  const t = S.localStream && S.localStream.getAudioTracks()[0];
  if (S.localStream && (!t || t.readyState !== 'live')) reopenMicSoon();
  for (const p of S.peers.values()) checkPeer(p, true);
});

// Mostra a chamada na central de mídia / tela de bloqueio do celular. Isso
// também ajuda o sistema a tratar a página como "em uso" com a tela apagada.
function mediaSession(on) {
  if (!('mediaSession' in navigator)) return;
  try {
    if (on) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: 'TalkSync · ' + ($('roomName').textContent || 'sala'),
        artist: S.name,
        artwork: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }],
      });
      navigator.mediaSession.playbackState = 'playing';
    } else {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = 'none';
    }
  } catch { /* não suportado */ }
}

// ================= participantes (dentro da sala) =================

function renderTiles() {
  const box = $('tiles');
  box.replaceChildren(selfTile());
  for (const p of S.peers.values()) {
    if (!p.tile) p.tile = buildPeerTile(p);
    box.append(p.tile.root);
    updateTile(p);
  }
}

let selfEls = null;
function selfTile() {
  if (!selfEls) {
    const root = el('div', { class: 'tile' });
    const avatar = el('div', { class: 'avatar' });
    const name = el('div', { class: 'name' });
    const status = el('div', { class: 'status' });
    const btn = el('button', { type: 'button', class: 'btn mute', onclick: toggleSelfMute });
    root.append(avatar, el('div', {}, [name, status]), btn);
    selfEls = { root, avatar, name, status, btn };
  }
  updateSelfTile();
  return selfEls.root;
}

function updateSelfTile() {
  if (!selfEls) return;
  selfEls.avatar.textContent = (S.name || '?').charAt(0).toUpperCase();
  selfEls.name.textContent = `${S.name} (você)`;
  selfEls.root.classList.toggle('is-muted', S.selfMuted);
  let status = 'Em silêncio';
  if (S.selfMuted) status = 'Seu microfone está mutado';
  else if (!S.localStream) status = 'Só ouvindo (sem microfone)';
  else if (S.mode === 'ptt' && !S.pttDown) status = 'Segure o botão para falar';
  selfEls.baseStatus = status;
  selfEls.status.textContent = status;
  selfEls.btn.classList.toggle('on', S.selfMuted);
  selfEls.btn.innerHTML = (S.selfMuted ? ICON_MIC_OFF : ICON_MIC);
  selfEls.btn.append(document.createTextNode(S.selfMuted ? 'Ativar meu mic' : 'Me mutar'));
  selfEls.btn.setAttribute('aria-label', S.selfMuted ? 'Ativar meu microfone' : 'Mutar meu microfone');

  const big = $('selfMuteBtn');
  big.classList.toggle('muted-on', S.selfMuted);
  big.querySelector('span').textContent = S.selfMuted ? 'Você está mutado' : 'Me mutar';
}

function buildPeerTile(p) {
  const root = el('div', { class: 'tile' });
  const avatar = el('div', { class: 'avatar' });
  const name = el('div', { class: 'name' });
  const status = el('div', { class: 'status' });
  const range = el('input', { type: 'range', min: '0', max: '100', value: String(p.volume) });
  const srLabel = el('span', { class: 'sr' });
  range.addEventListener('input', () => {
    p.volume = Number(range.value);
    S.volumes[p.name] = p.volume;
    store.set('volumes', JSON.stringify(S.volumes));
    applyPeerAudio(p);
  });
  const vol = el('label', { class: 'vol', html: ICON_SPK }, [srLabel, range]);
  const btn = el('button', {
    type: 'button', class: 'btn mute',
    onclick: () => { p.localMuted = !p.localMuted; applyPeerAudio(p); updateTile(p); },
  });
  root.append(avatar, el('div', {}, [name, status]), vol, btn);
  return { root, avatar, name, status, btn, srLabel };
}

function updateTile(p) {
  const t = p.tile;
  if (!t) return;
  t.avatar.textContent = (p.name || '?').charAt(0).toUpperCase();
  t.name.textContent = p.name;
  t.srLabel.textContent = `Volume de ${p.name}`;
  const muted = p.localMuted || p.remoteMuted;
  let status = 'Em silêncio';
  const ok = p.state === 'connected';
  if (!ok && p.offline) status = 'Sem sinal · esperando voltar…';
  else if (p.state === 'connecting' || p.state === 'new') status = 'Conectando…';
  else if (!ok) status = 'Sem áudio (reconectando…)';
  else if (p.localMuted) status = 'Mutado para você';
  else if (p.remoteMuted) status = 'Microfone mutado';
  t.baseStatus = status;
  t.status.textContent = p.speaking && !muted ? 'Falando' : status;
  t.root.classList.toggle('is-muted', muted);
  t.btn.classList.toggle('on', p.localMuted);
  t.btn.innerHTML = p.localMuted ? ICON_MIC_OFF : ICON_MIC;
  t.btn.append(document.createTextNode(p.localMuted ? 'Desmutar' : 'Mutar'));
  t.btn.setAttribute('aria-label', p.localMuted ? `Desmutar ${p.name} para mim` : `Mutar ${p.name} para mim`);
}

function toggleSelfMute() {
  S.selfMuted = !S.selfMuted;
  applyTrackState();
  updateSelfTile();
  send({ t: 'state', muted: S.selfMuted });
}

// ================= aperte para falar / modo =================

function setMode(mode) {
  S.mode = mode;
  store.set('mode', mode);
  S.pttDown = false;
  $('modeOpen').setAttribute('aria-pressed', String(mode === 'open'));
  $('modePtt').setAttribute('aria-pressed', String(mode === 'ptt'));
  $('pttBtn').hidden = mode !== 'ptt';
  $('pttHint').hidden = mode !== 'ptt' || matchMedia('(pointer: coarse)').matches;
  applyTrackState();
  updateSelfTile();
}

function setPtt(down) {
  if (S.mode !== 'ptt' || S.pttDown === down) return;
  S.pttDown = down;
  $('pttBtn').classList.toggle('down', down);
  $('pttBtn').textContent = down ? 'Falando…' : 'Segure para falar';
  applyTrackState();
  updateSelfTile();
}

const pttBtn = $('pttBtn');
pttBtn.addEventListener('pointerdown', (e) => { e.preventDefault(); pttBtn.setPointerCapture(e.pointerId); setPtt(true); });
['pointerup', 'pointercancel', 'lostpointercapture'].forEach((ev) => pttBtn.addEventListener(ev, () => setPtt(false)));
pttBtn.addEventListener('contextmenu', (e) => e.preventDefault());

const typing = () => ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName);
document.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && S.screen === 'room' && S.mode === 'ptt' && !typing()) { e.preventDefault(); setPtt(true); }
});
document.addEventListener('keyup', (e) => {
  if (e.code === 'Space' && S.screen === 'room') setPtt(false);
});
window.addEventListener('blur', () => setPtt(false));

// ================= medidores e "falando" (loop de animação) =================

const meters = [...document.querySelectorAll('[data-meter]')].map((m) => {
  const bars = [];
  for (let i = 0; i < 14; i++) {
    const b = document.createElement('i');
    b.style.height = 30 + i * 5 + '%';
    m.append(b);
    bars.push(b);
  }
  return { m, bars };
});

let lastSpeakCheck = 0;
function frame(ts) {
  requestAnimationFrame(frame);
  // medidor do próprio microfone (mostra mesmo mutado, para testar)
  const lvl = levelOf(S.localAnalyser);
  const lit = Math.min(14, Math.round(Math.sqrt(lvl) * 40));
  for (const { m, bars } of meters) {
    if (!m.offsetParent) continue;
    bars.forEach((b, i) => {
      b.className = i < lit ? (i >= 11 ? 'hot' : 'lit') : '';
    });
  }
  if (ts - lastSpeakCheck < 120 || S.screen !== 'room') return;
  lastSpeakCheck = ts;
  if (selfEls) {
    const talking = micOpen() && lvl > SPEAK_THRESHOLD;
    selfEls.root.classList.toggle('speaking', talking);
    selfEls.status.textContent = talking ? 'Falando' : selfEls.baseStatus;
  }
  for (const p of S.peers.values()) {
    const talking = !p.localMuted && !p.remoteMuted && levelOf(p.analyser) > SPEAK_THRESHOLD;
    if (talking !== p.speaking) {
      p.speaking = talking;
      p.tile && p.tile.root.classList.toggle('speaking', talking);
      if (p.tile) p.tile.status.textContent = talking ? 'Falando' : p.tile.baseStatus;
    }
  }
}
requestAnimationFrame(frame);

// ================= tela de entrada =================

function updateEnterBtn() {
  $('enterBtn').disabled = !$('nameInput').value.trim();
}

function openProfile() {
  S.editingProfile = true;
  $('loginTitle').textContent = 'Nome e dispositivos';
  $('enterBtn').textContent = 'Salvar';
  $('nameInput').value = S.name;
  updateEnterBtn();
  showScreen('login');
}

function enter() {
  const name = $('nameInput').value.trim().slice(0, 32);
  if (!name) return;
  audioCtx();
  S.name = name;
  store.set('name', name);
  $('helloName').textContent = name;
  send({ t: S.editingProfile ? 'rename' : 'hello', name, muted: S.selfMuted });
  updateSelfTile();
  for (const p of S.peers.values()) updateTile(p);
  showScreen(S.roomId ? 'room' : 'lobby');
  renderRooms();
}

$('nameInput').addEventListener('input', updateEnterBtn);
$('nameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') enter(); });
$('enterBtn').addEventListener('click', enter);
$('testBtn').addEventListener('click', testSound);
$('profileBtn').addEventListener('click', openProfile);
$('leaveBtn').addEventListener('click', leaveRoom);
$('selfMuteBtn').addEventListener('click', toggleSelfMute);
$('modeOpen').addEventListener('click', () => setMode('open'));
$('modePtt').addEventListener('click', () => setMode('ptt'));
$('settingsBtn').addEventListener('click', () => {
  const panel = $('settingsPanel');
  panel.hidden = !panel.hidden;
  $('settingsBtn').setAttribute('aria-expanded', String(!panel.hidden));
});
$('unlockBtn').addEventListener('click', () => {
  audioCtx();
  for (const p of S.peers.values()) p.audio && p.audio.play().catch(() => {});
  $('unlockBtn').hidden = true;
});
let inviteInfo = null;
$('inviteBtn').addEventListener('click', async () => {
  const panel = $('invitePanel');
  panel.hidden = !panel.hidden;
  $('inviteBtn').setAttribute('aria-expanded', String(!panel.hidden));
  if (panel.hidden) return;
  try {
    inviteInfo = await (await fetch('/info', { cache: 'no-store' })).json();
    $('nameUrl').textContent = inviteInfo.nameUrl;
    $('ipUrl').textContent = inviteInfo.ipUrl;
    $('qrImg').src = '/qr.svg?' + Date.now();
  } catch {
    $('nameUrl').textContent = location.origin;
  }
});
$('copyBtn').addEventListener('click', async () => {
  const text = inviteInfo ? inviteInfo.nameUrl : location.origin;
  try {
    await navigator.clipboard.writeText(text);
    toast('Endereço copiado');
  } catch {
    toast(text);
  }
});

$('createForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('roomInput').value.trim();
  if (!name) { $('roomInput').focus(); return; }
  send({ t: 'create-room', name });
  $('roomInput').value = '';
});
for (const id of ['micSelect', 'micSelect2']) $(id).addEventListener('change', (e) => setMicrophone(e.target.value));
for (const id of ['spkSelect', 'spkSelect2']) $(id).addEventListener('change', (e) => setOutput(e.target.value));

// ================= início =================

(async function init() {
  $('nameInput').value = S.name;
  updateEnterBtn();
  setMode(S.mode === 'ptt' ? 'ptt' : 'open');
  if (!canPickOutput) {
    $('spkField').hidden = true;
    $('spkField2').hidden = true;
    $('spkHint').hidden = false;
  }
  connect();
  if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    $('secureWarning').hidden = false;
    return;
  }
  await setMicrophone(S.micId);
  navigator.mediaDevices.addEventListener?.('devicechange', refreshDevices);
})();
