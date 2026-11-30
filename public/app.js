'use strict';
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = s => String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
const fdate = t => t ? new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—';
const ftime = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const vClass = n => n >= 80 ? 'ok' : n >= 50 ? 'warn' : 'bad';

// ---------------- API ----------------
let token = sessionStorage.getItem('invigil_token');
let user = null;
async function api(method, path, body, raw) {
  const res = await fetch('/api' + path, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (raw && res.ok) return res;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && token) { logout(true); }
    const e = new Error(data.error || 'Request failed'); e.status = res.status; throw e;
  }
  return data;
}

// ---------------- Views ----------------
const VIEWS = ['auth', 'exams', 'landing', 'examView', 'report', 'admin'];
function show(id) {
  VIEWS.forEach(v => $(v).classList.toggle('hide', v !== id));
  document.body.classList.toggle('auth-view', id === 'auth');
  document.body.classList.toggle('report-view', id === 'report');
  window.scrollTo(0, 0);
}
function renderNav() {
  const nav = $('nav');
  if (!user) { nav.innerHTML = '<span class="st">Exam proctoring</span>'; return; }
  nav.innerHTML = `<span class="who">${esc(user.name)} · ${esc(user.role)}</span><button class="btn ghost sm" id="logoutBtn">Sign out</button>`;
  $('logoutBtn').onclick = () => logout();
}
function logout(expired) {
  if (examOn) stopExam();
  if (user?.role === 'examiner') { closeAdminConnections(); lastLiveIds = ''; }
  token = null; user = null; sessionStorage.removeItem('invigil_token');
  renderNav(); show('auth');
  if (expired) $('authErr').textContent = 'Your session expired. Please sign in again.';
}
function enter() {
  renderNav();
  if (user.role === 'examiner') { show('admin'); adminTab('overview'); } else { show('exams'); loadExams(); }
}

// ---------------- Auth ----------------
let regMode = false;
function authMode(reg) {
  regMode = reg;
  $('tabLogin').setAttribute('aria-selected', !reg); $('tabReg').setAttribute('aria-selected', reg);
  $('fName').classList.toggle('hide', !reg); $('fInvite').classList.toggle('hide', !reg);
  $('authGo').textContent = reg ? 'Create account' : 'Sign in';
  $('aPass').autocomplete = reg ? 'new-password' : 'current-password';
  $('authErr').textContent = '';
}
$('tabLogin').onclick = () => authMode(false);
$('tabReg').onclick = () => authMode(true);
$('authForm').onsubmit = async e => {
  e.preventDefault(); $('authErr').textContent = ''; $('authGo').disabled = true;
  try {
    const body = { email: $('aEmail').value, password: $('aPass').value };
    if (regMode) { body.name = $('aName').value; if ($('aInvite').value.trim()) body.inviteCode = $('aInvite').value.trim(); }
    const r = await api('POST', regMode ? '/auth/register' : '/auth/login', body);
    token = r.token; user = r.user; sessionStorage.setItem('invigil_token', token);
    $('aPass').value = ''; enter();
  } catch (err) { $('authErr').textContent = err.message; }
  finally { $('authGo').disabled = false; }
};

// ---------------- Student: exam list ----------------
let currentExam = null;
async function loadExams() {
  const [{ exams }, { sessions }] = await Promise.all([api('GET', '/exams'), api('GET', '/me/sessions')]);
  $('examGrid').innerHTML = exams.length ? '' : '<p class="st">No exams are available yet.</p>';
  exams.forEach(ex => {
    const d = document.createElement('div'); d.className = 'panel card';
    const r = ex.lastResult;
    d.innerHTML = `<h3>${esc(ex.title)}</h3><p>${esc(ex.description)}</p>
      <p>${ex.questionCount} questions · ${Math.round(ex.durationSec / 60)} min</p>
      ${r ? `<p>Last attempt: <span class="badge ${vClass(r.integrity)}">${esc(r.verdict)}</span> · ${r.correct}/${r.total}</p>` : ''}
      <button class="btn">${ex.inProgressSessionId ? 'Resume exam' : r ? 'Retake exam' : 'Start exam'}</button>`;
    d.querySelector('button').onclick = () => { currentExam = ex; openLanding(); };
    $('examGrid').append(d);
  });
  $('mineTbl').innerHTML = sessions.filter(s => s.status !== 'in_progress').map(s =>
    `<tr><td>${esc(s.examTitle)}</td><td>${s.correct}/${s.total}</td><td>${s.integrity}</td>
     <td><span class="badge ${vClass(s.integrity)}">${esc(s.verdict)}</span></td><td>${fdate(s.submittedAt)}</td></tr>`).join('')
    || '<tr><td colspan="5" class="st">No attempts yet.</td></tr>';
}

// ---------------- System check ----------------
let stream = null, hasDevices = false, analyser = null, audioCtx = null, faceDet = null;
function setSt(id, txt, cls) { const e = $(id); e.textContent = txt; e.className = 'st ' + (cls || ''); }
async function fullscreenOk() { try { await document.documentElement.requestFullscreen(); return true; } catch { return false; } }
function releaseDevices() {
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = null; analyser = null; if (audioCtx) { audioCtx.close().catch(() => {}); audioCtx = null; }
}
function openLanding() {
  releaseDevices(); hasDevices = false;
  $('lTitle').textContent = currentExam.title;
  ['cCam', 'cMic', 'cFs', 'cFace'].forEach(i => setSt(i, 'Not checked', ''));
  $('begin').disabled = true; $('noDev').classList.add('hide'); $('startErr').textContent = '';
  $('chkMsg').textContent = 'Allow camera and microphone when asked. If you have no camera, choose “Continue without devices” to use browser monitoring only.';
  show('landing');
}
$('backExams').onclick = () => { releaseDevices(); show('exams'); loadExams(); };
$('runCheck').onclick = async () => {
  $('chkMsg').textContent = 'Checking…'; $('startErr').textContent = '';
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 }, audio: true });
    hasDevices = true; setSt('cCam', 'Ready', 'ok'); setSt('cMic', 'Ready', 'ok');
    $('vid').srcObject = stream; await $('vid').play().catch(() => {});
    setupAudio();
    if ('FaceDetector' in window) { try { faceDet = new FaceDetector({ fastMode: true, maxDetectedFaces: 3 }); } catch {} }
    setSt('cFace', faceDet ? 'Face count supported' : 'Face detection unsupported · motion only', faceDet ? 'ok' : 'warn');
    const fs = await fullscreenOk(); setSt('cFs', fs ? 'Ready' : 'Blocked', fs ? 'ok' : 'bad');
    $('chkMsg').textContent = 'All set. You can begin the exam.'; $('begin').disabled = false;
  } catch (e) {
    setSt('cCam', 'Unavailable', 'bad'); setSt('cMic', 'Unavailable', 'bad'); setSt('cFace', 'Skipped', '');
    $('chkMsg').textContent = 'Camera or microphone could not be opened (' + (e.name || 'error') + '). Allow access in your browser, or continue with browser monitoring only.';
    $('noDev').classList.remove('hide');
  }
};
function setupAudio() {
  try {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const src = audioCtx.createMediaStreamSource(stream);
    analyser = audioCtx.createAnalyser(); analyser.fftSize = 512; src.connect(analyser);
  } catch { analyser = null; }
}
$('noDev').onclick = async () => { hasDevices = false; await fullscreenOk(); startExam(); };
$('begin').onclick = startExam;

// ---------------- Exam ----------------
let examOn = false, session = null, questions = [], ans = {}, cur = 0, deadlineLocal = 0, score = 100;
let timerH, loopH, saveH, quiet = false;
let prevFrame = null, noFace = 0, still = 0, loud = 0;
const lastSent = {};
const displayedMessageIds = new Set();
const w = $('work'), wc = w.getContext('2d', { willReadFrequently: true });

async function startExam() {
  $('startErr').textContent = '';
  let data;
  try { data = await api('POST', `/exams/${currentExam.id}/start`, { hasDevices }); }
  catch (e) { $('startErr').textContent = e.message; return; }
  session = data.session; questions = data.questions; ans = data.answers || {}; cur = 0;
  score = session.integrity; deadlineLocal = Date.now() + data.remainingMs;
  Object.keys(lastSent).forEach(k => delete lastSent[k]);
  prevFrame = null; noFace = still = loud = 0;
  show('examView'); examOn = true;
  $('log').innerHTML = ''; updScore(); renderQ();
  data.events.slice().reverse().forEach(e => addLog(e.message + (e.penalty ? ` (−${e.penalty})` : ''), e.level, e.at));
  if (hasDevices) { $('vid').srcObject = stream; $('vid').play().catch(() => {}); $('dCam').className = 'dot'; $('dMic').className = 'dot'; }
  else { $('dCam').className = 'dot off'; $('dMic').className = 'dot off'; }
  addLog('Exam started' + (hasDevices ? '' : ' (browser monitoring only)'), '');
  connectCandidateMonitor();
  beginCandidateMessagePolling();
  tick(); timerH = setInterval(tick, 1000); loopH = setInterval(monitor, 500);
}
function tick() {
  const left = Math.max(0, Math.round((deadlineLocal - Date.now()) / 1000));
  $('timer').textContent = fmt(left);
  if (left <= 0) finish(true);
}
function stopExam() {
  closeThirdEye();
  closeCandidateMonitor();
  examOn = false;
  clearInterval(timerH);
  clearInterval(loopH);
  clearTimeout(saveH);
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  releaseDevices();
}


// ---------------- Third Eye phone camera ----------------

let thirdEyeSocket = null;
let thirdEyePeer = null;
let thirdEyePairToken = null;
let thirdEyeLocalIce = [];
let thirdEyeRemoteIce = [];
let monitorSocket = null;
const monitorPeers = new Map();
let monitorPollH = null;
let monitorReconnectH = null;
let messageCursor = 0;

function closeCandidateMonitor() {
  clearInterval(monitorPollH); monitorPollH = null;
  clearTimeout(monitorReconnectH); monitorReconnectH = null;
  for (const pc of monitorPeers.values()) pc.close();
  monitorPeers.clear();
  if (monitorSocket) { const socket = monitorSocket; monitorSocket = null; socket.onclose = null; try { socket.close(); } catch {} }
}

async function connectMonitorPeer(peerId) {
  if (monitorPeers.has(peerId)) return;
  const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
  monitorPeers.set(peerId, pc);
  if (stream) for (const track of stream.getVideoTracks()) pc.addTrack(track, stream);
  const phoneStream = $('thirdEyeVideo')?.srcObject;
  if (phoneStream) for (const track of phoneStream.getVideoTracks()) pc.addTrack(track, phoneStream);
  pc.onicecandidate = e => { if (e.candidate && monitorSocket?.readyState === WebSocket.OPEN) monitorSocket.send(JSON.stringify({ type: 'ice', peerId, data: e.candidate })); };
  pc.onconnectionstatechange = () => { if (['failed', 'closed'].includes(pc.connectionState)) { pc.close(); monitorPeers.delete(peerId); } };
  monitorSocket?.send(JSON.stringify({ type: 'status', peerId, data: {
    cameraAvailable: !!stream, localStreamId: stream?.id || null,
    phoneStreamId: $('thirdEyeVideo')?.srcObject?.id || null,
    browserFaceDetection: typeof window.FaceDetector === 'function'
  }}));
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  monitorSocket?.send(JSON.stringify({ type: 'offer', peerId, data: pc.localDescription }));
}

async function renegotiateMonitorPeer(peerId, pc) {
  if (pc.signalingState !== 'stable' || monitorSocket?.readyState !== WebSocket.OPEN) return;
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  monitorSocket.send(JSON.stringify({ type: 'offer', peerId, data: pc.localDescription }));
}

async function openCandidateMonitor() {
  try {
    const { token: cap } = await api('POST', `/sessions/${session.id}/monitor-capability`, {});
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    monitorSocket = new WebSocket(`${protocol}//${location.host}/?role=monitor&cap=${encodeURIComponent(cap)}`);
    monitorSocket.onopen = () => monitorSocket.send(JSON.stringify({ type: 'status', data: {
      cameraAvailable: !!stream, phoneStreamId: $('thirdEyeVideo')?.srcObject?.id || null
    }}));
    monitorSocket.onmessage = async ev => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      try {
        if (msg.type === 'subscribe') await connectMonitorPeer(msg.peerId);
        else if (msg.type === 'answer' && monitorPeers.has(msg.peerId)) await monitorPeers.get(msg.peerId).setRemoteDescription(msg.data);
        else if (msg.type === 'ice' && monitorPeers.has(msg.peerId)) await monitorPeers.get(msg.peerId).addIceCandidate(msg.data);
        else if (msg.type === 'peer-left' && monitorPeers.has(msg.peerId)) { monitorPeers.get(msg.peerId).close(); monitorPeers.delete(msg.peerId); }
      } catch (err) { console.warn('Examiner monitor connection failed:', err.message); }
    };
    const socket = monitorSocket;
    monitorSocket.onclose = () => {
      if (monitorSocket === socket) monitorSocket = null;
      if (examOn) monitorReconnectH = setTimeout(() => {
        openCandidateMonitor().then(beginCandidateMessagePolling).catch(() => {});
      }, 2500);
    };
  } catch (err) { console.warn('Examiner monitoring unavailable:', err.message); }
}

async function connectCandidateMonitor() {
  closeCandidateMonitor();
  await openCandidateMonitor();
}

function beginCandidateMessagePolling() {
  clearInterval(monitorPollH);
  messageCursor = 0;
  displayedMessageIds.clear(); $('candidateMessages').replaceChildren();
  monitorPollH = setInterval(async () => {
    if (!examOn || !session?.id) return;
    try {
      const { messages } = await api('GET', `/sessions/${session.id}/messages?after=${messageCursor}`);
      for (const msg of messages) {
        messageCursor = Math.max(messageCursor, msg.id);
        addCandidateMessage(msg);
        if (msg.senderRole === 'examiner' && msg.kind === 'warning') toast('Examiner warning: ' + msg.body);
      }
      const data = await api('GET', `/sessions/${session.id}`);
      if (data.session.status !== 'in_progress') {
        stopExam(); renderReport(data, $('repSum'), $('repTbl'), $('repLog')); show('report');
      }
    } catch (err) { if (err.status === 409 || err.status === 404) stopExam(); }
  }, 2500);
}

function addCandidateMessage(msg) {
  if (displayedMessageIds.has(msg.id)) return;
  displayedMessageIds.add(msg.id);
  const li = document.createElement('li'); li.className = `message-item ${msg.senderRole === 'examiner' ? 'from-examiner' : ''}`;
  const label = document.createElement('b'); label.textContent = msg.kind === 'warning' ? 'Examiner warning' : (msg.senderRole === 'examiner' ? 'Examiner' : 'You');
  const body = document.createElement('span'); body.textContent = msg.body;
  const time = document.createElement('time'); time.textContent = fdate(msg.createdAt);
  li.append(label, body, time); $('candidateMessages').append(li);
}

$('candidateMessageForm').onsubmit = async e => {
  e.preventDefault();
  const input = $('candidateMessageInput'), body = input.value.trim();
  if (!body || !session?.id) return;
  try {
    const { message } = await api('POST', `/sessions/${session.id}/messages`, { body });
    addCandidateMessage(message); messageCursor = Math.max(messageCursor, message.id); input.value = '';
  } catch (err) { toast('Message not sent: ' + err.message); }
};

function setThirdEyeStatus(message) {
  const el = $('thirdEyeStatus');
  if (el) el.textContent = message;
}

function closeThirdEye() {
  if (thirdEyeSocket) {
    try { thirdEyeSocket.close(); } catch {}
    thirdEyeSocket = null;
  }

  if (thirdEyePeer) {
    try { thirdEyePeer.close(); } catch {}
    thirdEyePeer = null;
  }

  thirdEyePairToken = null;
  thirdEyeLocalIce = [];
  thirdEyeRemoteIce = [];

  const video = $('thirdEyeVideo');
  if (video) {
    video.pause();
    video.srcObject = null;
    video.style.display = 'none';
  }

  const qr = $('thirdEyeQr');
  if (qr) qr.replaceChildren();
}

async function addRemoteIceCandidate(peer, candidate, label) {
  try { await peer.addIceCandidate(candidate); }
  catch (err) { console.warn(`${label} ICE candidate was ignored:`, err.message); }
}

async function applyPendingIceCandidates(peer, pending, label) {
  for (const candidate of pending.splice(0)) {
    await addRemoteIceCandidate(peer, candidate, label);
  }
}

async function pairThirdEyePhone() {
  if (!examOn || !session?.id) {
    setThirdEyeStatus('Start the exam before pairing a phone.');
    return;
  }

  const btn = $('thirdEyePair');
  btn.disabled = true;
  setThirdEyeStatus('Creating secure pairing QR code…');
  $('thirdEyeQr').replaceChildren();

  try {
    closeThirdEye();

    const data = await api(
      'POST',
      `/sessions/${session.id}/third-eye/pair`,
      {}
    );

    thirdEyePairToken = new URL(data.phoneUrl).searchParams.get('token');

    const img = document.createElement('img');
    img.alt = 'Third Eye phone pairing QR code';
    img.src = data.qrDataUrl;
    img.style.cssText =
      'width:260px;max-width:100%;height:auto;background:#fff;padding:8px;border-radius:8px';
    $('thirdEyeQr').append(img);

    const link = document.createElement('a');
    link.href = data.phoneUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Open phone pairing page';
    link.style.display = 'block';
    link.style.marginTop = '8px';
    $('thirdEyeQr').append(link);

    setThirdEyeStatus(
      'Scan this QR code with your phone within 5 minutes. Use HTTPS for phone camera access.'
    );

    const wsProtocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl =
      `${wsProtocol}//${location.host}/?role=laptop&token=${encodeURIComponent(thirdEyePairToken)}`;

    thirdEyeSocket = new WebSocket(wsUrl);
    const pairingSocket = thirdEyeSocket;

    pairingSocket.onopen = () => {
      if (thirdEyeSocket === pairingSocket) setThirdEyeStatus('QR ready. Waiting for phone camera…');
    };

    pairingSocket.onerror = () => {
      if (thirdEyeSocket === pairingSocket) setThirdEyeStatus('Could not connect to signaling server.');
    };

    pairingSocket.onclose = () => {
      if (thirdEyeSocket !== pairingSocket) return;
      thirdEyePeer?.close();
      thirdEyePeer = null;
      thirdEyeRemoteIce = [];
      thirdEyeSocket = null;
      if (examOn && thirdEyePairToken) {
        setThirdEyeStatus('Pairing connection closed. Generate a new QR code.');
      }
    };

    pairingSocket.onmessage = async event => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }

      try {
        if (msg.type === 'ready') {
          if (thirdEyePeer) thirdEyePeer.close();
          thirdEyeRemoteIce = [];

          thirdEyePeer = new RTCPeerConnection({
            iceServers: [
              { urls: 'stun:stun.l.google.com:19302' }
            ]
          });
          thirdEyePeer.addTransceiver('video', { direction: 'recvonly' });

          thirdEyePeer.onicecandidate = e => {
            if (e.candidate &&
                thirdEyeSocket?.readyState === WebSocket.OPEN) {
              thirdEyeSocket.send(JSON.stringify({
                type: 'ice',
                data: e.candidate
              }));
            }
          };

          thirdEyePeer.ontrack = e => {
            const v = $('thirdEyeVideo');
            v.srcObject = e.streams[0];
            v.style.display = 'block';
            v.play().catch(() => {});
            setThirdEyeStatus('Phone camera connected.');
            for (const [peerId, monitorPc] of monitorPeers) {
              if (!monitorPc.getSenders().some(sender => sender.track === e.track)) monitorPc.addTrack(e.track, e.streams[0]);
              renegotiateMonitorPeer(peerId, monitorPc).catch(err => console.warn('Third Eye monitor update failed:', err.message));
            }
          };

          const offer = await thirdEyePeer.createOffer();
          await thirdEyePeer.setLocalDescription(offer);

          thirdEyeSocket.send(JSON.stringify({
            type: 'offer',
            data: thirdEyePeer.localDescription
          }));

        } else if (msg.type === 'answer' && thirdEyePeer) {
          await thirdEyePeer.setRemoteDescription(msg.data);
          await applyPendingIceCandidates(thirdEyePeer, thirdEyeRemoteIce, 'Third Eye phone');

        } else if (msg.type === 'ice' && thirdEyePeer) {
          if (thirdEyePeer.remoteDescription) {
            await addRemoteIceCandidate(thirdEyePeer, msg.data, 'Third Eye phone');
          } else {
            thirdEyeRemoteIce.push(msg.data);
          }
        }
      } catch (e) {
        setThirdEyeStatus(
          'Camera connection failed: ' + (e.message || 'WebRTC error')
        );
      }
    };

  } catch (e) {
    setThirdEyeStatus('Could not create pairing: ' + e.message);
  } finally {
    btn.disabled = false;
  }
}

$('thirdEyePair')?.addEventListener('click', pairThirdEyePhone);

function renderQ() {
  const q = questions[cur];
  $('qNum').textContent = `Question ${cur + 1} of ${questions.length}`;
  $('qText').textContent = q.text; $('opts').innerHTML = '';
  q.options.forEach((t, i) => {
    const l = document.createElement('label'); l.className = 'opt' + (ans[q.id] === i ? ' sel' : '');
    l.innerHTML = '<input type="radio" name="o"' + (ans[q.id] === i ? ' checked' : '') + '>'; l.append(t);
    l.onclick = ev => { ev.preventDefault(); ans[q.id] = i; renderQ(); queueSave(); };
    $('opts').append(l);
  });
  $('prev').disabled = cur === 0; $('next').disabled = cur === questions.length - 1;
}
$('prev').onclick = () => { cur--; renderQ(); };
$('next').onclick = () => { cur++; renderQ(); };

function queueSave() {
  $('saveSt').textContent = 'Saving…'; clearTimeout(saveH);
  saveH = setTimeout(async () => {
    try { await api('PUT', `/sessions/${session.id}/answers`, { answers: ans }); $('saveSt').textContent = 'Answers saved'; }
    catch (e) { $('saveSt').textContent = e.status === 409 ? 'Exam closed' : 'Could not save — will retry on submit'; }
  }, 400);
}

$('submit').onclick = () => {
  quiet = true; const ok = confirm('Submit your exam now?'); setTimeout(() => quiet = false, 800);
  if (ok) finish(false);
};

function addLog(msg, lvl, at) {
  const li = document.createElement('li');
  li.innerHTML = `<span class="t">${ftime(at || Date.now())}</span><span class="${esc(lvl || '')}"></span>`;
  li.lastChild.textContent = msg; $('log').prepend(li);
}
function toast(m) {
  const d = document.createElement('div'); d.className = 'flash'; d.textContent = '⚠ ' + m;
  document.body.append(d); setTimeout(() => d.remove(), 2200);
}
function updScore() {
  $('score').textContent = score; const m = $('meter'); m.style.width = score + '%';
  m.style.background = score > 75 ? 'var(--ok)' : score > 45 ? 'var(--warn)' : 'var(--bad)';
}

// Report a suspicious event to the server. The server decides the penalty.
async function report(type) {
  if (!examOn || quiet) return;
  const now = Date.now();
  if (lastSent[type] && now - lastSent[type] < 5000) return;
  lastSent[type] = now;
  try {
    const r = await api('POST', `/sessions/${session.id}/events`, { events: [{ type }] });
    score = r.integrity; updScore();
    r.accepted.forEach(ev => { addLog(`${ev.message} (−${ev.penalty})`, ev.level, ev.at); toast(ev.message); });
  } catch (e) { if (e.status === 409) finish(true); }
}

async function finish(timedOut) {
  if (!examOn) return;
  stopExam();
  let r;
  try { r = await api('POST', `/sessions/${session.id}/submit`, { answers: ans }); }
  catch (e) { alert('Could not submit: ' + e.message); show('exams'); loadExams(); return; }
  renderReport(r, $('repSum'), $('repTbl'), $('repLog'));
  show('report');
}
function renderReport(r, sumEl, tblEl, logEl, extraRows = '') {
  const s = r.session;
  sumEl.innerHTML = `Verdict: <span class="badge ${vClass(s.integrity)}">${esc(s.verdict)}</span>${s.status === 'expired' ? ' · time expired' : ''}`;
  tblEl.innerHTML = extraRows +
    `<tr><th>Answer score</th><td>${s.correct} / ${s.total}</td></tr>
     <tr><th>Integrity score</th><td>${s.integrity} / 100</td></tr>
     <tr><th>Flagged events</th><td>${r.flagged.length}</td></tr>
     <tr><th>Time used</th><td>${fmt(r.timeUsedSec)}</td></tr>
     <tr><th>Monitoring</th><td>${s.hasDevices ? 'Camera, microphone and browser' : 'Browser only'}</td></tr>`;
  logEl.innerHTML = r.flagged.length ? '' : '<li>No events were flagged.</li>';
  r.flagged.forEach(e => {
    const li = document.createElement('li');
    li.innerHTML = `<span class="t">${ftime(e.at)}</span><span class="${esc(e.level)}"></span>`;
    li.lastChild.textContent = `${e.message} (−${e.penalty})`; logEl.append(li);
  });
}
$('again').onclick = () => { show('exams'); loadExams(); };

// ---------------- Monitoring (runs in the browser; only flags leave it) ----------------
async function monitor() {
  if (!examOn || !hasDevices) return;
  const v = $('vid'); if (v.readyState < 2) return;
  wc.drawImage(v, 0, 0, 64, 48);
  const d = wc.getImageData(0, 0, 64, 48).data; let sum = 0;
  for (let i = 0; i < d.length; i += 4) sum += (d[i] + d[i + 1] + d[i + 2]) / 3;
  const bright = sum / (d.length / 4);
  let diff = 0;
  if (prevFrame) { for (let i = 0; i < d.length; i += 4) diff += Math.abs(d[i] - prevFrame[i]); diff /= d.length / 4; }
  prevFrame = new Uint8ClampedArray(d);
  if (bright < 18) { noFace++; $('dCam').className = 'dot off'; if (noFace >= 4) report('cover'); }
  else {
    let faces = null;
    if (faceDet) { try { faces = await faceDet.detect(v); } catch { faceDet = null; setSt('cFace', 'Face detection unsupported · motion only', 'warn'); } }
    if (faces) {
      if (faces.length === 0) { noFace++; $('dCam').className = 'dot off'; if (noFace >= 4) report('face'); }
      else { noFace = 0; $('dCam').className = 'dot'; if (faces.length > 1) report('multi'); }
    } else {
      if (diff < 0.25) still++; else still = 0;
      if (diff > 28) report('move');
      if (still >= 40) report('still');
      $('dCam').className = 'dot'; noFace = 0;
    }
  }
  if (analyser) {
    const a = new Uint8Array(analyser.fftSize); analyser.getByteTimeDomainData(a);
    let s = 0; for (const x of a) s += Math.abs(x - 128);
    if (s / a.length > 14) { loud++; $('dMic').className = 'dot off'; if (loud >= 4) report('audio'); }
    else { loud = 0; $('dMic').className = 'dot'; }
  }
}
document.addEventListener('visibilitychange', () => {
  if (!examOn) return;
  if (document.hidden) { $('dTab').className = 'dot off'; report('tab'); } else $('dTab').className = 'dot';
});
window.addEventListener('blur', () => { if (examOn) report('blur'); });
document.addEventListener('fullscreenchange', () => { if (examOn && !document.fullscreenElement) report('fs'); });
['copy', 'cut', 'paste'].forEach(ev => document.addEventListener(ev, e => {
  if (examOn && !isTyping(e.target)) { e.preventDefault(); report(ev); }
}));
document.addEventListener('contextmenu', e => { if (examOn) { e.preventDefault(); report('ctx'); } });
document.addEventListener('keydown', e => {
  if (examOn && (e.ctrlKey || e.metaKey) && ['c', 'v', 'x', 'p', 's', 'u'].includes(e.key.toLowerCase())) { e.preventDefault(); report('key'); }
});
function isTyping() { return false; } // exam answers are multiple choice: block clipboard everywhere

// ---------------- Examiner ----------------
const ADM = ['admOverview', 'admLive', 'admCandidates', 'admReview', 'admReports', 'admExams', 'admEditor', 'admDetail'];
function admShow(id) { ADM.forEach(v => $(v).classList.toggle('hide', v !== id)); }
let adminView = 'overview', adminRefreshH = null;
function adminTab(t) {
  adminView = t;
  const pane = ({ overview: 'admOverview', live: 'admLive', candidates: 'admCandidates', review: 'admReview', exams: 'admExams', reports: 'admReports' })[t] || 'admOverview';
  admShow(pane);
  document.querySelectorAll('[data-admin-view]').forEach(b => b.classList.toggle('active', b.dataset.adminView === t));
  const titles = { overview: 'Overview', live: 'Live monitoring', candidates: 'Candidates', review: 'Review queue', exams: 'Exams', reports: 'Reports' };
  $('adminViewTitle').textContent = titles[t] || 'Overview';
  clearInterval(adminRefreshH); adminRefreshH = null;
  if (t === 'overview' || t === 'live') adminRefreshH = setInterval(loadLive, 5000);
  if (t === 'overview') loadOverview();
  if (t === 'live') loadLive();
  if (t === 'candidates') loadCandidates();
  if (t === 'review') loadReviewQueue();
  if (t === 'exams') loadAdminExams();
  if (t === 'reports') loadReportCards();
}
document.querySelectorAll('[data-admin-view]').forEach(b => b.addEventListener('click', () => adminTab(b.dataset.adminView)));
$('adminRefresh').onclick = () => adminTab(adminView);

async function loadOverview() {
  const [st, ex] = await Promise.all([api('GET', '/admin/stats'), api('GET', '/admin/exams')]);
  $('stats').innerHTML = [['Active exams', st.exams], ['Candidates', st.students], ['Completed sessions', st.sessions],
    ['Live sessions', st.live], ['Need review', st.needsReview]].map(([l, n]) => `<div class="stat"><b>${n || 0}</b><span>${l}</span></div>`).join('');
  const sel = $('fExam'), keep = sel.value;
  sel.innerHTML = '<option value="">All exams</option>' + ex.exams.map(e => `<option value="${e.id}">${esc(e.title)}</option>`).join('');
  sel.value = keep; await loadSessions(); loadLive();
}
async function loadSessions() {
  const q = new URLSearchParams(); if ($('fExam').value) q.set('examId', $('fExam').value); if ($('fStatus').value) q.set('status', $('fStatus').value);
  const { sessions } = await api('GET', '/admin/sessions?' + q);
  $('sessTbl').innerHTML = sessions.map(s => `<tr class="click" data-id="${s.id}">
    <td>${esc(s.student)}<br><span class="who">${esc(s.email)}</span></td><td>${esc(s.examTitle)}</td>
    <td>${esc(s.status.replace('_', ' '))}</td><td>${s.correct ?? '—'}${s.total ? ' / ' + s.total : ''}</td>
    <td><span class="badge ${vClass(s.integrity)}">${s.integrity}</span></td><td>${s.flagged}</td><td>${s.reviewed ? '✓' : ''}</td></tr>`).join('')
    || '<tr><td colspan="7" class="st">No sessions yet.</td></tr>';
  $('sessTbl').querySelectorAll('tr.click').forEach(tr => tr.onclick = () => openSession(tr.dataset.id));
}
$('fExam').onchange = loadSessions; $('fStatus').onchange = loadSessions; $('refresh').onclick = loadOverview;

let lastLiveIds = '';
const adminMonitorConnections = new Map();
const adminThirdEyeConnections = new Map();
function closeAdminConnections() {
  for (const conn of adminMonitorConnections.values()) { conn.pc?.close(); conn.ws?.close(); clearVideoCard(conn.card); }
  for (const [id, conn] of adminThirdEyeConnections) { conn.pendingIce?.splice(0); conn.peer?.close(); conn.socket?.close(); clearVideoCard(document.querySelector(`[data-live-card="${id}"]`)); }
  adminMonitorConnections.clear(); adminThirdEyeConnections.clear();
}
function clearVideoCard(card) {
  if (!card) return;
  card.querySelectorAll('video').forEach(video => { video.pause(); video.srcObject = null; video.classList.remove('visible'); });
  card.querySelector('.camera-placeholder')?.classList.remove('hide');
}
async function loadLive() {
  if (!user || user.role !== 'examiner') return;
  try {
    const live = await api('GET', '/admin/live');
    $('liveNavCount').textContent = live.sessions.length;
    $('liveUpdated').textContent = 'Updated ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const ids = live.sessions.map(s => s.id).join(',');
    if (ids !== lastLiveIds) {
      for (const [id, conn] of adminMonitorConnections) if (!live.sessions.some(s => String(s.id) === id)) {
        conn.pc?.close(); conn.ws?.close(); clearVideoCard(conn.card); adminMonitorConnections.delete(id);
      }
      for (const [id, conn] of adminThirdEyeConnections) if (!live.sessions.some(s => String(s.id) === id)) {
        conn.pendingIce?.splice(0); conn.peer?.close(); conn.socket?.close(); clearVideoCard(document.querySelector(`[data-live-card="${id}"]`)); adminThirdEyeConnections.delete(id);
      }
      lastLiveIds = ids;
      $('liveGrid').innerHTML = live.sessions.length ? live.sessions.map(s => liveCardMarkup(s)).join('') : '<div class="empty-state"><span>◉</span><h3>No active examinations</h3><p>Live candidates will appear here when they begin an exam.</p></div>';
      $('liveGrid').querySelectorAll('[data-monitor]').forEach(b => b.onclick = () => connectExaminerMonitor(b.dataset.monitor));
      $('liveGrid').querySelectorAll('[data-pair]').forEach(b => b.onclick = () => pairExaminerPhone(b.dataset.pair));
      $('liveGrid').querySelectorAll('[data-terminate]').forEach(b => b.onclick = () => terminateSession(b.dataset.terminate));
      $('liveGrid').querySelectorAll('[data-message-form]').forEach(form => form.onsubmit = e => sendExaminerMessage(e, form.dataset.messageForm));
      $('liveGrid').querySelectorAll('[data-warning]').forEach(b => b.onclick = () => { const form = b.closest('form'); form.dataset.warning = 'true'; form.requestSubmit(); });
      $('liveGrid').querySelectorAll('[data-history]').forEach(details => details.ontoggle = () => { if (details.open) loadMessageHistory(details.dataset.history, details.querySelector('ul')); });
    }
    live.sessions.forEach(s => {
      const card = document.querySelector(`[data-live-card="${s.id}"]`);
      if (!card) return;
      card.querySelectorAll('[data-camera-status]').forEach(el => el.textContent = s.hasDevices ? 'Candidate camera available' : 'Candidate camera unavailable');
      card.querySelector('[data-phone-status]').textContent = s.phoneConnected ? 'Third Eye connected' : 'Third Eye not connected';
      card.querySelector('[data-session-age]').textContent = 'Started ' + fdate(s.startedAt);
      const integrityBadge = card.querySelector('.live-card-head .badge');
      integrityBadge.textContent = `${s.integrity} integrity · ${s.flagged} flags`;
      integrityBadge.className = `badge ${vClass(s.integrity)}`;
    });
    $('recentActivity').innerHTML = live.recentEvents.length ? live.recentEvents.map(ev => `<li><span class="activity-mark ${esc(ev.level)}">!</span><span><b>${esc(ev.student)}</b><small>${esc(ev.message)} · ${esc(ev.exam_title)}</small></span><time>${fdate(ev.at)}</time><button class="text-button" data-open-session="${ev.session_id}">Review</button></li>`).join('') : '<li class="empty-inline">No suspicious events have been reported.</li>';
    $('recentActivity').querySelectorAll('[data-open-session]').forEach(b => b.onclick = () => openSession(b.dataset.openSession));
  } catch (err) { console.warn('Could not refresh live status:', err.message); }
}

function liveCardMarkup(s) {
  return `<article class="live-card" data-live-card="${s.id}" data-phone-stream="">
    <div class="live-card-head"><div><span class="status-dot"></span><b>${esc(s.student)}</b><small>${esc(s.examTitle)}</small></div><span class="badge ${vClass(s.integrity)}">${s.integrity} integrity · ${s.flagged} flags</span></div>
    <div class="camera-wrap"><video data-front-video autoplay muted playsinline></video><video data-phone-video autoplay muted playsinline class="phone-feed"></video><div class="camera-placeholder"><span>◉</span><b>Camera preview</b><small data-camera-status>${s.hasDevices ? 'Waiting for examiner connection' : 'Candidate camera unavailable'}</small></div></div>
    <div class="feed-status"><span data-camera-status>${s.hasDevices ? 'Camera available' : 'Camera unavailable'}</span><span data-phone-status>${s.phoneConnected ? 'Third Eye connected' : 'Third Eye not connected'}</span></div>
    <div class="capability-status" data-detection-status>Detection capability is reported by the candidate browser.</div>
    <small class="muted" data-session-age>Started ${fdate(s.startedAt)}</small>
    <div class="live-actions"><button class="btn sm" data-monitor="${s.id}" ${typeof RTCPeerConnection === 'undefined' ? 'disabled title="WebRTC is unavailable in this browser"' : ''}>${typeof RTCPeerConnection === 'undefined' ? 'WebRTC unavailable' : 'Connect camera'}</button><button class="btn ghost sm" data-pair="${s.id}">Pair phone</button><button class="btn danger ghost sm" data-terminate="${s.id}">End exam</button></div>
    <form class="message-form live-message" data-message-form="${s.id}"><input maxlength="1000" placeholder="Message or warning…" aria-label="Send candidate message"><button class="btn ghost sm" type="submit">Send</button><button class="btn warning sm" type="button" data-warning="${s.id}">Warn</button></form>
    <details class="message-history" data-history="${s.id}"><summary>Warning and message history</summary><ul class="message-list"><li class="empty-inline">Open to load history.</li></ul></details>
  </article>`;
}

async function connectExaminerMonitor(sessionId) {
  const key = String(sessionId), card = document.querySelector(`[data-live-card="${key}"]`);
  if (!card) return;
  const button = card.querySelector('[data-monitor]'); button.disabled = true; button.textContent = 'Connecting…';
  try {
    adminMonitorConnections.get(key)?.ws?.close(); adminMonitorConnections.get(key)?.pc?.close();
    const { token: cap } = await api('POST', `/admin/sessions/${key}/monitor-capability`, {});
    const peerId = crypto.randomUUID();
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${location.host}/?role=monitor&cap=${encodeURIComponent(cap)}&peerId=${encodeURIComponent(peerId)}`);
    const conn = { ws, pc: null, pendingIce: [], peerId, card };
    adminMonitorConnections.set(key, conn);
    ws.onmessage = async ev => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      try {
        if (msg.type === 'status') {
          conn.localStreamId = msg.data?.localStreamId; conn.phoneStreamId = msg.data?.phoneStreamId;
          card.dataset.phoneStream = conn.phoneStreamId || '';
          card.querySelector('[data-detection-status]').textContent = msg.data?.browserFaceDetection ? 'Browser face-count API available · side-glance detection unavailable' : 'Face-count API unsupported · motion checks only · side-glance detection unavailable';
        } else if (msg.type === 'offer') {
          conn.pc?.close();
          const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] }); conn.pc = pc;
          pc.ontrack = trackEvent => {
            const feed = trackEvent.streams[0];
            const video = feed?.id === conn.phoneStreamId ? card.querySelector('[data-phone-video]') : card.querySelector('[data-front-video]');
            video.srcObject = feed || new MediaStream([trackEvent.track]); video.classList.add('visible');
            card.querySelector('.camera-placeholder').classList.add('hide');
          };
          pc.onicecandidate = ice => { if (ice.candidate && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ice', peerId, data: ice.candidate })); };
          await pc.setRemoteDescription(msg.data);
          for (const ice of conn.pendingIce) await pc.addIceCandidate(ice); conn.pendingIce = [];
          const answer = await pc.createAnswer(); await pc.setLocalDescription(answer);
          ws.send(JSON.stringify({ type: 'answer', data: pc.localDescription }));
          button.textContent = 'Camera connected';
        } else if (msg.type === 'ice') {
          if (conn.pc?.remoteDescription) await conn.pc.addIceCandidate(msg.data); else conn.pendingIce.push(msg.data);
        } else if (msg.type === 'candidate-offline') { button.textContent = 'Candidate disconnected'; }
        else if (msg.type === 'candidate-online') { button.textContent = 'Candidate reconnected'; }
      } catch (err) { console.warn('Examiner video negotiation failed:', err.message); button.textContent = 'Connection failed'; }
    };
    ws.onerror = () => { button.textContent = 'Connection unavailable'; };
    ws.onclose = () => { if (adminMonitorConnections.get(key) === conn) { conn.pc?.close(); adminMonitorConnections.delete(key); } };
  } catch (err) { button.textContent = err.message; }
  finally { button.disabled = false; }
}

async function pairExaminerPhone(sessionId) {
  try {
    const key = String(sessionId);
    const previous = adminThirdEyeConnections.get(key);
    if (previous) {
      previous.pendingIce?.splice(0);
      previous.peer?.close();
      previous.socket?.close();
    }
    const data = await api('POST', `/sessions/${sessionId}/third-eye/pair`, {});
    $('pairDialogQr').replaceChildren(); const img = document.createElement('img'); img.src = data.qrDataUrl; img.alt = 'Third Eye pairing QR code'; $('pairDialogQr').append(img);
    $('pairDialogStatus').textContent = 'Scan from the candidate phone within 5 minutes. Use the same HTTPS host as the exam.';
    $('pairDialog').showModal();
    const token = new URL(data.phoneUrl).searchParams.get('token');
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${protocol}//${location.host}/?role=laptop&token=${encodeURIComponent(token)}`);
    const state = { socket, peer: null, pendingIce: [] }; adminThirdEyeConnections.set(key, state);
    socket.onopen = () => { $('pairDialogStatus').textContent = 'QR ready. Waiting for phone camera permission…'; };
    socket.onmessage = async event => {
      let msg; try { msg = JSON.parse(event.data); } catch { return; }
      try {
        if (msg.type === 'ready') {
          state.peer?.close();
          state.pendingIce.splice(0);
          const peer = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] }); state.peer = peer;
          peer.addTransceiver('video', { direction: 'recvonly' });
          peer.onicecandidate = e => { if (e.candidate && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ice', data: e.candidate })); };
          peer.ontrack = async e => {
            const card = document.querySelector(`[data-live-card="${sessionId}"]`);
            const video = card?.querySelector('[data-phone-video]');
            if (!video) {
              $('pairDialogStatus').textContent = 'Phone video arrived, but this candidate’s monitoring card is no longer available.';
              return;
            }
            video.srcObject = e.streams[0] || new MediaStream([e.track]);
            video.classList.add('visible');
            card.querySelector('.camera-placeholder')?.classList.add('hide');
            try {
              await video.play();
              card.querySelector('[data-phone-status]').textContent = 'Third Eye video streaming';
              $('pairDialogStatus').textContent = 'Third Eye camera is streaming to the examiner.';
            } catch {
              card.querySelector('[data-phone-status]').textContent = 'Phone video received · playback needs a tap';
              $('pairDialogStatus').textContent = 'Phone video received. Close this dialog, then tap the phone preview to start playback.';
              video.addEventListener('click', () => {
                video.play().then(() => {
                  card.querySelector('[data-phone-status]').textContent = 'Third Eye video streaming';
                  $('pairDialogStatus').textContent = 'Third Eye camera is streaming to the examiner.';
                }).catch(() => {
                  $('pairDialogStatus').textContent = 'Playback is still blocked. Check the browser’s media playback settings.';
                });
              }, { once: true });
            }
          };
          peer.onconnectionstatechange = () => { if (['failed', 'disconnected'].includes(peer.connectionState)) $('pairDialogStatus').textContent = 'Phone video connection interrupted. Pair again to retry.'; };
          const offer = await peer.createOffer(); await peer.setLocalDescription(offer);
          socket.send(JSON.stringify({ type: 'offer', data: peer.localDescription }));
        } else if (msg.type === 'answer' && state.peer) {
          await state.peer.setRemoteDescription(msg.data);
          await applyPendingIceCandidates(state.peer, state.pendingIce, 'Admin Third Eye phone');
        } else if (msg.type === 'ice') {
          if (state.peer?.remoteDescription) await addRemoteIceCandidate(state.peer, msg.data, 'Admin Third Eye phone');
          else state.pendingIce.push(msg.data);
        }
      } catch (err) { $('pairDialogStatus').textContent = 'Phone video setup failed: ' + err.message; }
    };
    socket.onerror = () => { $('pairDialogStatus').textContent = 'Could not connect to signaling. Check the active exam and retry.'; };
    socket.onclose = () => {
      if (adminThirdEyeConnections.get(key) !== state) return;
      state.pendingIce.splice(0);
      state.peer?.close(); state.peer = null;
      const video = document.querySelector(`[data-live-card="${sessionId}"] [data-phone-video]`);
      if (video) { video.pause(); video.srcObject = null; video.classList.remove('visible'); }
      adminThirdEyeConnections.delete(key);
    };
  } catch (err) { alert('Could not create phone pairing: ' + err.message); }
}
$('closePair').onclick = () => $('pairDialog').close();

async function terminateSession(id) {
  const reason = prompt('Reason for ending this examination (at least 5 characters):');
  if (reason === null) return;
  try { await api('POST', `/admin/sessions/${id}/terminate`, { reason }); await loadLive(); await loadOverview(); }
  catch (err) { alert('Examination was not ended: ' + err.message); }
}

async function sendExaminerMessage(e, id) {
  e.preventDefault(); const form = e.currentTarget; const input = form.querySelector('input'); const body = input.value.trim(); if (!body) return;
  const warn = form.dataset.warning === 'true';
  try { await api('POST', `/admin/sessions/${id}/messages`, { body, kind: warn ? 'warning' : 'message' }); input.value = ''; delete form.dataset.warning;
    const details = document.querySelector(`[data-history="${id}"]`); if (details?.open) loadMessageHistory(id, details.querySelector('ul'));
  }
  catch (err) { alert('Message was not sent: ' + err.message); }
}

async function loadMessageHistory(id, list) {
  try {
    const { messages } = await api('GET', `/admin/sessions/${id}/messages`);
    list.innerHTML = messages.map(m => `<li class="message-item ${m.senderRole === 'examiner' ? 'from-examiner' : ''}"><b>${m.kind === 'warning' ? 'Warning' : esc(m.senderRole)}</b><span>${esc(m.body)}</span><time>${fdate(m.createdAt)}</time></li>`).join('') || '<li class="empty-inline">No messages yet.</li>';
  } catch (err) { list.innerHTML = `<li class="empty-inline">History unavailable: ${esc(err.message)}</li>`; }
}

async function loadCandidates() {
  const q = new URLSearchParams({ page: String(candidatesPage), pageSize: String(candidatesPageSize) }); if ($('candidateSearch').value.trim()) q.set('search', $('candidateSearch').value.trim());
  const { candidates, total } = await api('GET', '/admin/candidates?' + q); candidatesTotal = total;
  $('candidateTbl').innerHTML = candidates.map(c => `<tr><td><b>${esc(c.name)}</b><br><span class="muted">${esc(c.email)}</span></td><td>${fdate(c.created_at)}</td><td><span class="account-pill ${c.is_active ? 'active' : 'inactive'}">${c.is_active ? 'Active' : 'Deactivated'}</span></td><td>${c.session_count}</td><td><button class="btn ghost sm" data-candidate="${c.id}">Details</button></td></tr>`).join('') || '<tr><td colspan="5" class="empty-inline">No candidates found.</td></tr>';
  $('candidateTbl').querySelectorAll('[data-candidate]').forEach(b => b.onclick = () => openCandidate(b.dataset.candidate));
  const start = total ? (candidatesPage - 1) * candidatesPageSize + 1 : 0;
  const end = Math.min(total, candidatesPage * candidatesPageSize);
  $('candidatePageLabel').textContent = `${start}–${end} of ${total} candidates`;
  $('candidatePrev').disabled = candidatesPage <= 1;
  $('candidateNext').disabled = end >= total;
}
let candidateSearchH, candidatesPage = 1, candidatesPageSize = 50, candidatesTotal = 0;
$('candidateSearch').addEventListener('input', () => { clearTimeout(candidateSearchH); candidatesPage = 1; candidateSearchH = setTimeout(loadCandidates, 250); });
$('candidatePrev').onclick = () => { if (candidatesPage > 1) { candidatesPage--; loadCandidates(); } };
$('candidateNext').onclick = () => { if (candidatesPage * candidatesPageSize < candidatesTotal) { candidatesPage++; loadCandidates(); } };

async function openCandidate(id) {
  const { candidate, sessions } = await api('GET', `/admin/candidates/${id}`);
  const box = $('candidateDetail'); box.classList.remove('hide');
  box.innerHTML = `<div class="section-heading"><div><h2>${esc(candidate.name)}</h2><p>${esc(candidate.email)} · Registered ${fdate(candidate.created_at)}</p></div><button class="btn ghost sm" id="candidateStatus">${candidate.is_active ? 'Deactivate account' : 'Reactivate account'}</button></div><h3>Examination history</h3><div class="scroll"><table><thead><tr><th>Exam</th><th>Status</th><th>Score</th><th>Integrity</th><th>Flags</th><th></th></tr></thead><tbody>${sessions.map(s => `<tr><td>${esc(s.examTitle)}</td><td>${esc(s.status)}</td><td>${s.correct ?? '—'}${s.total ? ' / ' + s.total : ''}</td><td>${s.integrity}</td><td>${s.flagged}</td><td><button class="text-button" data-open-session="${s.id}">Review</button></td></tr>`).join('') || '<tr><td colspan="6">No examination attempts yet.</td></tr>'}</tbody></table></div>`;
  box.querySelectorAll('[data-open-session]').forEach(b => b.onclick = () => openSession(b.dataset.openSession));
  $('candidateStatus').onclick = async () => {
    if (candidate.is_active && !confirm(`Deactivate ${candidate.name}'s account? Existing examination records will be kept.`)) return;
    try { await api('PATCH', `/admin/candidates/${id}/status`, { active: !candidate.is_active }); await loadCandidates(); await openCandidate(id); }
    catch (err) { alert(err.message); }
  };
}

async function loadReviewQueue() {
  const { sessions } = await api('GET', '/admin/review-queue');
  $('reviewTbl').innerHTML = sessions.map(s => `<tr><td><b>${esc(s.student)}</b><br><span class="muted">${esc(s.email)}</span></td><td>${esc(s.examTitle)}</td><td>${s.correct ?? '—'}${s.total ? ' / ' + s.total : ''}</td><td><span class="badge ${vClass(s.integrity)}">${s.integrity}</span></td><td>${s.flagged}</td><td>${fdate(s.submittedAt)}</td><td><button class="btn ghost sm" data-review="${s.id}">Review</button></td></tr>`).join('') || '<tr><td colspan="7" class="empty-inline">The review queue is clear.</td></tr>';
  $('reviewTbl').querySelectorAll('[data-review]').forEach(b => b.onclick = () => openSession(b.dataset.review));
}

async function loadReportCards() {
  const { exams } = await api('GET', '/admin/exams');
  $('reportCards').innerHTML = exams.map(e => `<article class="panel report-card"><div class="eyebrow">EXAM REPORT</div><h3>${esc(e.title)}</h3><p>${e.questionCount} questions · ${Math.round(e.durationSec / 60)} minutes</p><div class="report-summary" id="report-${e.id}">Loading report…</div><button class="btn ghost sm" data-exam-report="${e.id}">Download exam CSV</button></article>`).join('') || '<p class="empty-inline">No exams have been created.</p>';
  $('reportCards').querySelectorAll('.report-card').forEach(card => { const events = document.createElement('div'); events.className = 'report-events muted'; events.textContent = 'Flag summary loading…'; card.insertBefore(events, card.querySelector('[data-exam-report]')); });
  for (const e of exams) {
    try {
      const { summary, eventRows } = await api('GET', `/admin/exams/${e.id}/report`);
      $(`report-${e.id}`).innerHTML = `<span><b>${summary.attempts || 0}</b> attempts</span><span><b>${summary.candidates || 0}</b> candidates</span><span><b>${summary.avgPercent ?? '—'}%</b> average score</span><span><b>${summary.avgIntegrity ?? '—'}</b> average integrity</span>`;
      const card = $('reportCards').querySelector(`[data-exam-report="${e.id}"]`).closest('.report-card');
      card.querySelector('.report-events').textContent = eventRows.length ? `Most common flags: ${eventRows.slice(0, 3).map(row => `${row.message} (${row.count})`).join(' · ')}` : 'No suspicious events recorded.';
    }
    catch (err) { $(`report-${e.id}`).textContent = 'Report unavailable: ' + err.message; }
  }
  $('reportCards').querySelectorAll('[data-exam-report]').forEach(b => b.onclick = async () => {
    try { const res = await api('GET', `/admin/sessions.csv?examId=${b.dataset.examReport}`, null, true); const blob = await res.blob(); const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `invigil-exam-${b.dataset.examReport}.csv`; a.click(); URL.revokeObjectURL(a.href); }
    catch (err) { alert('Could not download report: ' + err.message); }
  });
}
$('csv').onclick = async () => {
  const res = await api('GET', '/admin/sessions.csv', null, true); const blob = await res.blob();
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'invigil-sessions.csv'; a.click(); URL.revokeObjectURL(a.href);
};

let detailId = null, detailOrigin = 'overview';
async function openSession(id) {
  detailOrigin = adminView;
  const [r, messageData] = await Promise.all([api('GET', '/admin/sessions/' + id), api('GET', `/admin/sessions/${id}/messages`)]); detailId = id;
  $('adminViewTitle').textContent = 'Session review';
  $('dTitle').textContent = `${r.student.name} — ${r.exam.title}`;
  renderReport(r, $('dSum'), $('dTbl'), $('dLog'),
    `<tr><th>Student</th><td>${esc(r.student.name)} (${esc(r.student.email)})</td></tr><tr><th>Started</th><td>${fdate(r.session.startedAt)}</td></tr>`);
  $('dAns').innerHTML = r.answers.map((a, i) => `<p><b>${i + 1}. ${esc(a.text)}</b><br>
    <span class="ans ${a.chosen === a.correct ? 'good' : 'wrong'}">${a.chosen === null ? 'No answer' : esc(a.options[a.chosen])}</span>
    ${a.chosen === a.correct ? '' : ` · correct: ${esc(a.options[a.correct])}`}</p>`).join('');
  $('dMessages').innerHTML = messageData.messages.map(m => `<li class="message-item ${m.senderRole === 'examiner' ? 'from-examiner' : ''}"><b>${m.kind === 'warning' ? 'Warning' : esc(m.senderRole)}</b><span>${esc(m.body)}</span><time>${fdate(m.createdAt)}</time></li>`).join('') || '<li class="empty-inline">No examiner warnings or candidate messages.</li>';
  $('dNote').value = r.note || ''; $('dRev').checked = r.reviewed; admShow('admDetail');
}
$('backSess').onclick = () => adminTab(detailOrigin);
$('dSave').onclick = async () => {
  await api('PATCH', '/admin/sessions/' + detailId, { note: $('dNote').value, reviewed: $('dRev').checked });
  $('dSave').textContent = 'Saved ✓'; setTimeout(() => $('dSave').textContent = 'Save review', 1500);
};

async function loadAdminExams() {
  const { exams } = await api('GET', '/admin/exams');
  $('admExamList').innerHTML = exams.length ? '' : '<p class="st">No exams yet.</p>';
  exams.forEach(e => {
    const d = document.createElement('div'); d.className = 'panel card';
    d.innerHTML = `<h3>${esc(e.title)} ${e.active ? '' : '<span class="badge">archived</span>'}</h3><p>${esc(e.description)}</p>
      <p>${e.questionCount} questions · ${Math.round(e.durationSec / 60)} min · ${e.sessionCount} attempts</p>
      <div class="row"><button class="btn sm" data-a="edit">Edit</button><button class="btn ghost sm" data-a="del">${e.sessionCount ? 'Archive' : 'Delete'}</button></div>`;
    d.querySelector('[data-a=edit]').onclick = () => openEditor(e.id);
    d.querySelector('[data-a=del]').onclick = async () => {
      if (!confirm(e.sessionCount ? 'Archive this exam? Students will no longer see it.' : 'Delete this exam?')) return;
      await api('DELETE', '/admin/exams/' + e.id); loadAdminExams();
    };
    $('admExamList').append(d);
  });
}

let editId = null, edQs = [], edLocked = false;
const blankQ = () => ({ text: '', options: ['', '', '', ''], answer: 0 });
$('newExam').onclick = () => openEditor(null);
async function openEditor(id) {
  editId = id; edLocked = false; $('edErr').textContent = ''; $('edLock').textContent = '';
  if (id) {
    const { exam } = await api('GET', '/admin/exams/' + id);
    $('edTitleH').textContent = 'Edit exam'; $('edTitle').value = exam.title; $('edDesc').value = exam.description;
    $('edDur').value = Math.round(exam.durationSec / 60); edQs = exam.questions;
    if (exam.sessionCount) { edLocked = true; $('edLock').textContent = 'Students have already taken this exam, so questions are locked. You can still change the title, description and duration.'; }
  } else {
    $('edTitleH').textContent = 'New exam'; $('edTitle').value = ''; $('edDesc').value = ''; $('edDur').value = 30; edQs = [blankQ()];
  }
  renderQEditor(); admShow('admEditor');
}
function renderQEditor() {
  const box = $('edQs'); box.innerHTML = ''; $('addQ').classList.toggle('hide', edLocked);
  edQs.forEach((q, qi) => {
    const d = document.createElement('div'); d.className = 'qedit';
    d.innerHTML = `<label class="field"><span>Question ${qi + 1}</span><textarea ${edLocked ? 'disabled' : ''}></textarea></label><div class="opts"></div>
      ${edLocked ? '' : '<button class="btn ghost sm" data-a="addo">+ Option</button> <button class="btn ghost sm" data-a="delq">Remove question</button>'}`;
    const ta = d.querySelector('textarea'); ta.value = q.text; ta.oninput = () => q.text = ta.value;
    const ob = d.querySelector('.opts');
    q.options.forEach((o, oi) => {
      const r = document.createElement('div'); r.className = 'orow';
      r.innerHTML = `<input type="radio" name="c${qi}" title="Correct answer" ${q.answer === oi ? 'checked' : ''} ${edLocked ? 'disabled' : ''}>
        <input type="text" maxlength="300" placeholder="Option ${oi + 1}" ${edLocked ? 'disabled' : ''}>
        ${edLocked || q.options.length <= 2 ? '' : '<button class="btn ghost sm" type="button">✕</button>'}`;
      const [rad, txt] = r.querySelectorAll('input'); txt.value = o;
      rad.onchange = () => q.answer = oi; txt.oninput = () => q.options[oi] = txt.value;
      const x = r.querySelector('button'); if (x) x.onclick = () => { q.options.splice(oi, 1); if (q.answer >= q.options.length) q.answer = 0; else if (q.answer > oi) q.answer--; renderQEditor(); };
      ob.append(r);
    });
    const ao = d.querySelector('[data-a=addo]'); if (ao) ao.onclick = () => { if (q.options.length < 8) { q.options.push(''); renderQEditor(); } };
    const dq = d.querySelector('[data-a=delq]'); if (dq) dq.onclick = () => { if (edQs.length > 1) { edQs.splice(qi, 1); renderQEditor(); } };
    box.append(d);
  });
}
$('addQ').onclick = () => { edQs.push(blankQ()); renderQEditor(); };
$('cancelExam').onclick = () => adminTab('exams');
$('saveExam').onclick = async () => {
  $('edErr').textContent = '';
  const body = { title: $('edTitle').value, description: $('edDesc').value, durationMinutes: Number($('edDur').value) };
  if (!edLocked) body.questions = edQs;
  try {
    if (editId) await api('PUT', '/admin/exams/' + editId, body); else await api('POST', '/admin/exams', body);
    adminTab('exams');
  } catch (e) { $('edErr').textContent = e.message; }
};

// ---------------- Boot ----------------
(async function boot() {
  if (token) {
    try { user = (await api('GET', '/auth/me')).user; enter(); return; } catch { token = null; }
  }
  show('auth');
})();
