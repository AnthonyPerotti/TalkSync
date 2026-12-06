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

let reconnectDelay = 1000;
function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  S.ws = ws;
  setConn('wait', 'Conectando…');
  ws.onopen = () => {
    reconnectDelay = 1000;
    S.connected = true;
    setConn('on', 'Conectado · ' + location.host);
  };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    onMessage(msg);
  };
  ws.onclose = () => {
    S.connected = false;
    setConn('off', 'Sem conexão · tentando de novo…');
    if (S.roomId) {
      S.wantRoomId = S.roomId;
      closeAllPeers();
      S.roomId = null;
    }
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 10000);
  };
}

function setConn(state, text) {
  $('connDot').className = 'dot' + (state === 'on' ? ' on' : state === 'off' ? ' off' : '');
  $('connText').textContent = text;
}

function send(msg) {
  if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(msg));
}

function onMessage(msg) {
  switch (msg.t) {
    case 'welcome':
      S.myId = msg.id;
      if (msg.version) $('version').textContent = 'v' + msg.version;
      if (S.screen !== 'login' && S.name) {
        send({ t: 'hello', name: S.name, muted: S.selfMuted });
        if (S.wantRoomId) send({ t: 'join', roomId: S.wantRoomId });
      }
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
      addPeer(msg.peer, false);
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
      if (p) { p.name = msg.peer.name; p.remoteMuted = msg.peer.muted; updateTile(p); }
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

function addPeer(info, initiator) {
  if (S.peers.has(info.id)) return S.peers.get(info.id);
  const pc = new RTCPeerConnection({ iceServers: [] }); // rede local: não precisa de STUN/TURN
  const p = {
    id: info.id,
    name: info.name,
    remoteMuted: !!info.muted,
    pc,
    audio: null,
    analyser: null,
    pending: [],
    localMuted: false,
    volume: S.volumes[info.name] ?? 100,
    speaking: false,
    state: 'connecting',
    tile: null,
  };
  S.peers.set(info.id, p);

  if (S.localStream && S.localStream.getAudioTracks().length) {
    for (const t of S.localStream.getAudioTracks()) pc.addTrack(t, S.localStream);
  } else {
    pc.addTransceiver('audio', { direction: 'recvonly' }); // entrou só para ouvir
  }

  pc.onicecandidate = (e) => {
    if (e.candidate) send({ t: 'signal', to: p.id, data: { candidate: e.candidate } });
  };
  pc.ontrack = (e) => attachRemote(p, e.streams[0] || new MediaStream([e.track]));
  pc.onconnectionstatechange = () => {
    p.state = pc.connectionState;
    updateTile(p);
    if (pc.connectionState === 'failed' && initiator) {
      pc.restartIce && pc.restartIce();
      makeOffer(p, true);
    }
  };

  if (initiator) makeOffer(p);
  renderTiles();
  return p;
}

async function makeOffer(p, iceRestart = false) {
  try {
    const offer = await p.pc.createOffer({ iceRestart });
    await p.pc.setLocalDescription(offer);
    send({ t: 'signal', to: p.id, data: { sdp: p.pc.localDescription } });
  } catch (e) {
    console.warn('offer falhou', e);
  }
}

async function onSignal(from, data) {
  if (!S.roomId) return;
  let p = S.peers.get(from);
  if (!p) {
    const member = currentRoom()?.members.find((m) => m.id === from);
    p = addPeer({ id: from, name: member ? member.name : '…', muted: member?.muted }, false);
  }
  try {
    if (data.sdp) {
      await p.pc.setRemoteDescription(data.sdp);
      for (const c of p.pending.splice(0)) await p.pc.addIceCandidate(c).catch(() => {});
      if (data.sdp.type === 'offer') {
        await p.pc.setLocalDescription(await p.pc.createAnswer());
        send({ t: 'signal', to: from, data: { sdp: p.pc.localDescription } });
      }
    } else if (data.candidate) {
      if (p.pc.remoteDescription) await p.pc.addIceCandidate(data.candidate).catch(() => {});
      else p.pending.push(data.candidate);
    }
  } catch (e) {
    console.warn('sinalização falhou', e);
  }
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
  for (const info of peers) addPeer(info, true); // quem chega liga para quem já estava
  keepAwake(true);
}

function leaveRoom() {
  send({ t: 'leave' });
  closeAllPeers();
  S.roomId = null;
  S.wantRoomId = null;
  keepAwake(false);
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
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && S.screen === 'room') keepAwake(true);
});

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
  if (p.state === 'connecting' || p.state === 'new') status = 'Conectando…';
  else if (p.state === 'failed' || p.state === 'disconnected') status = 'Sem áudio (reconectando…)';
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
