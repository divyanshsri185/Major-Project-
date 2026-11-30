// End-to-end smoke test. Runs the real server against a temporary database.
process.env.DB_PATH = require('path').join(require('os').tmpdir(), `invigil-test-${Date.now()}.db`);
process.env.JWT_SECRET = 'test-secret';
process.env.EXAMINER_INVITE_CODE = 'letmein';
process.env.ADMIN_PASSWORD = 'AdminPass123!';
const assert = require('assert');
const http = require('http');
const { WebSocket } = require('ws');
const { seed } = require('./../src/seed');
const { app, attachWebSockets } = require('./../src/server');
const db = require('./../src/db');
const { migrateSessionStatus } = require('./../src/migrations');
const Database = require('better-sqlite3');
const ok = (n) => console.log('  ✓ ' + n);

(async () => {
  const legacy = new Database(':memory:');
  legacy.pragma('foreign_keys = ON');
  legacy.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY); CREATE TABLE exams(id INTEGER PRIMARY KEY);
    CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, exam_id INTEGER NOT NULL REFERENCES exams(id),
      user_id INTEGER NOT NULL REFERENCES users(id), started_at INTEGER NOT NULL, deadline INTEGER NOT NULL,
      submitted_at INTEGER, status TEXT NOT NULL DEFAULT 'in_progress' CHECK(status IN ('in_progress','submitted','expired')),
      answers TEXT NOT NULL DEFAULT '{}', integrity INTEGER NOT NULL DEFAULT 100, correct INTEGER, total INTEGER,
      has_devices INTEGER NOT NULL DEFAULT 0, reviewed INTEGER NOT NULL DEFAULT 0, reviewer_note TEXT NOT NULL DEFAULT '');
    CREATE TABLE events(id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sessions(id), type TEXT);
    INSERT INTO users VALUES(1); INSERT INTO exams VALUES(1);
    INSERT INTO sessions(id,exam_id,user_id,started_at,deadline,answers) VALUES(7,1,1,100,200,'{"1":0}');
    INSERT INTO events VALUES(1,7,'tab');`);
  assert.equal(migrateSessionStatus(legacy), true);
  assert.equal(legacy.prepare('SELECT answers FROM sessions WHERE id=7').get().answers, '{"1":0}');
  legacy.prepare("UPDATE sessions SET status='terminated' WHERE id=7").run();
  assert.equal(legacy.pragma('foreign_key_check').length, 0);
  assert.equal(migrateSessionStatus(legacy), false); legacy.close(); ok('terminated status migration preserves legacy records and is idempotent');

  seed({ quiet: true });
  const srv = http.createServer(app); attachWebSockets(srv); srv.listen(0, '127.0.0.1');
  await new Promise(resolve => srv.once('listening', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (method, path, body, token) => {
    const r = await fetch(base + '/api' + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let j; try { j = JSON.parse(text); } catch { j = text; } return { status: r.status, body: j };
  };
  // auth
  let r = await call('POST', '/auth/register', { name: 'Ann Student', email: 'ann@x.com', password: 'password1' });
  assert.equal(r.status, 201); const ann = r.body.token; ok('student registers');
  r = await call('POST', '/auth/register', { name: 'Ann Two', email: 'ANN@x.com', password: 'password1' }); assert.equal(r.status, 409); ok('duplicate email rejected (case-insensitive)');
  r = await call('POST', '/auth/register', { name: 'Eve', email: 'eve@x.com', password: 'password1', inviteCode: 'wrong' }); assert.equal(r.status, 403); ok('bad invite code rejected');
  r = await call('POST', '/auth/login', { email: 'ann@x.com', password: 'nope' }); assert.equal(r.status, 401); ok('wrong password rejected');
  r = await call('POST', '/auth/login', { email: 'examiner@invigil.local', password: 'AdminPass123!' }); assert.equal(r.status, 200); const adm = r.body.token; ok('seeded examiner logs in');

  // permissions
  r = await call('GET', '/admin/stats', null, ann); assert.equal(r.status, 403); ok('student blocked from admin API');
  r = await call('GET', '/admin/candidates', null, ann); assert.equal(r.status, 403); ok('student blocked from candidate directory');
  r = await call('GET', '/exams'); assert.equal(r.status, 401); ok('unauthenticated blocked');

  // exam start — answers must never reach the student
  r = await call('GET', '/exams', null, ann); const examId = r.body.exams[0].id;
  r = await call('POST', `/exams/${examId}/start`, { hasDevices: true }, ann); assert.equal(r.status, 201);
  assert.ok(!JSON.stringify(r.body).includes('"answer"')); ok('correct answers are not sent to the student');
  const sid = r.body.session.id; const qs = r.body.questions;
  const r2 = await call('POST', `/exams/${examId}/start`, {}, ann); assert.equal(r2.body.session.id, sid); ok('second start resumes the same session');

  // events: server-authoritative penalties + rate limit + unknown types
  r = await call('POST', `/sessions/${sid}/events`, { events: [{ type: 'tab' }, { type: 'tab' }, { type: 'bogus' }, { type: 'submit' }, { type: 'multi', penalty: -999 }] }, ann);
  assert.equal(r.body.accepted.length, 2); assert.equal(r.body.integrity, 100 - 10 - 10); ok('penalties set by server; duplicates, unknown & forged types ignored');

  // answers
  const chosen = {}; qs.forEach((q, i) => chosen[q.id] = i === 0 ? 1 : 0); // correct for Q1 (index 1) and Q4 (index 0)
  r = await call('PUT', `/sessions/${sid}/answers`, { answers: { ...chosen, 99999: 1 } }, ann); assert.equal(r.status, 200);
  r = await call('GET', `/sessions/${sid}`, null, ann); assert.equal(Object.keys(r.body.answers).length, qs.length); ok('answers autosave (foreign question ids dropped)');

  // another student cannot touch it
  r = await call('POST', '/auth/register', { name: 'Bob', email: 'bob@x.com', password: 'password1' }); const bob = r.body.token;
  r = await call('GET', `/sessions/${sid}`, null, bob); assert.equal(r.status, 404); ok("students cannot access each other's sessions");

  // submit + grading
  r = await call('POST', `/sessions/${sid}/submit`, { answers: chosen }, ann);
  assert.equal(r.body.session.status, 'submitted'); assert.equal(r.body.session.correct, 2); // Q1 (idx 1) and Q4 (idx 0) are right
  ok(`graded on the server: ${r.body.session.correct}/${r.body.session.total}, integrity ${r.body.session.integrity}, verdict "${r.body.session.verdict}"`);
  r = await call('POST', `/sessions/${sid}/events`, { events: [{ type: 'tab' }] }, ann); assert.equal(r.status, 409); ok('events rejected after submission');
  r = await call('PUT', `/sessions/${sid}/answers`, { answers: { [qs[0].id]: 0 } }, ann); assert.equal(r.status, 409); ok('answers locked after submission');

  // server-side timer
  r = await call('POST', `/exams/${examId}/start`, {}, bob); const bobSid = r.body.session.id;
  db.prepare('UPDATE sessions SET deadline=? WHERE id=?').run(Date.now() - 60_000, bobSid);
  r = await call('PUT', `/sessions/${bobSid}/answers`, { answers: { [qs[0].id]: 1 } }, bob); assert.equal(r.status, 409);
  r = await call('GET', `/sessions/${bobSid}`, null, bob); assert.equal(r.body.session.status, 'expired'); ok('expired sessions are auto-closed by the server');

  // examiner views
  r = await call('GET', '/admin/sessions', null, adm); assert.equal(r.body.sessions.length, 2);
  r = await call('GET', `/admin/sessions/${sid}`, null, adm); assert.ok(r.body.events.length >= 4 && r.body.answers[0].correct !== undefined); ok('examiner sees full timeline and correct answers');
  r = await call('PATCH', `/admin/sessions/${sid}`, { reviewed: true, note: 'Looked at tab switches; fine.' }, adm); assert.equal(r.status, 200);
  r = await fetch(base + '/api/admin/sessions.csv', { headers: { Authorization: 'Bearer ' + adm } }); const csv = await r.text(); assert.ok(csv.startsWith('Session,Student')); ok('CSV export works');

  r = await call('GET', '/admin/candidates?page=1&pageSize=10', null, adm); assert.ok(r.body.candidates.some(c => c.email === 'ann@x.com')); assert.ok(r.body.total >= r.body.candidates.length); ok('examiner candidate directory supports searchable pagination');
  r = await call('GET', `/admin/candidates/${db.prepare("SELECT id FROM users WHERE email='ann@x.com'").get().id}`, null, adm); assert.equal(r.body.candidate.email, 'ann@x.com'); ok('examiner can view candidate details and history');

  r = await call('POST', '/auth/register', { name: 'Cara Candidate', email: 'cara@x.com', password: 'password1' }); const cara = r.body.token;
  r = await call('POST', `/exams/${examId}/start`, { hasDevices: true }, cara); const caraSid = r.body.session.id;
  r = await call('GET', '/admin/live', null, adm); assert.ok(r.body.sessions.some(s => s.id === caraSid)); ok('examiner live view reports active candidates');
  r = await call('GET', `/admin/exams/${examId}/report`, null, adm); assert.equal(typeof r.body.summary.attempts, 'number'); ok('per-exam reporting returns real attempt statistics');
  r = await call('PATCH', `/admin/candidates/${db.prepare("SELECT id FROM users WHERE email='cara@x.com'").get().id}/status`, { active: false }, adm); assert.equal(r.status, 409); ok('candidate deactivation is blocked during an active examination');
  r = await call('POST', `/admin/sessions/${caraSid}/messages`, { kind: 'warning', body: 'Please keep your face visible.' }, bob); assert.equal(r.status, 403);
  r = await call('POST', `/admin/sessions/${caraSid}/messages`, { kind: 'warning', body: 'Please keep your face visible.' }, adm); assert.equal(r.status, 201);
  r = await call('GET', `/sessions/${caraSid}/messages`, null, cara); assert.equal(r.body.messages[0].kind, 'warning');
  r = await call('POST', `/sessions/${caraSid}/messages`, { body: 'Understood.' }, cara); assert.equal(r.status, 201);
  r = await call('GET', `/admin/sessions/${caraSid}/messages`, null, adm); assert.equal(r.body.messages.length, 2); ok('examiner warnings and candidate text replies persist with history');
  r = await call('GET', `/admin/sessions/${caraSid}/messages`, null, bob); assert.equal(r.status, 403); ok('students cannot read examiner communication');
  r = await call('POST', `/sessions/${caraSid}/third-eye/pair`, {}, cara); assert.equal(r.status, 201); assert.ok(r.body.qrDataUrl.startsWith('data:image/png')); const phoneToken = new URL(r.body.phoneUrl).searchParams.get('token'); ok('Third Eye QR pairing API returns a usable pairing link');

  const wsBase = base.replace(/^http/, 'ws');
  const openWs = url => new Promise((resolve, reject) => { const ws = new WebSocket(url); ws.once('open', () => resolve(ws)); ws.once('error', reject); });
  const nextMessage = ws => new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('WebSocket message timed out')), 3000); ws.once('message', raw => { clearTimeout(timer); resolve(JSON.parse(raw.toString())); }); });
  const laptopWs = await openWs(`${wsBase}/?role=laptop&token=${phoneToken}`);
  const readyFromPhone = nextMessage(laptopWs);
  const phoneWs = await openWs(`${wsBase}/?role=phone&token=${phoneToken}`); phoneWs.send(JSON.stringify({ type: 'ready' }));
  assert.equal((await readyFromPhone).type, 'ready'); ok('Third Eye WebSocket signaling relays phone pairing messages');
  r = await call('GET', '/admin/live', null, adm); assert.equal(r.body.sessions.find(s => s.id === caraSid).phoneConnected, true); ok('live status reflects an actually connected Third Eye phone');
  const pairedPhoneClosed = new Promise(resolve => phoneWs.once('close', resolve));
  laptopWs.close(); await pairedPhoneClosed;

  r = await call('POST', `/sessions/${caraSid}/third-eye/pair`, {}, adm); assert.equal(r.status, 201); const examinerPhoneToken = new URL(r.body.phoneUrl).searchParams.get('token');
  const examinerLaptopWs = await openWs(`${wsBase}/?role=laptop&token=${examinerPhoneToken}`);
  const examinerPhoneReady = nextMessage(examinerLaptopWs);
  const examinerPhoneWs = await openWs(`${wsBase}/?role=phone&token=${examinerPhoneToken}`); examinerPhoneWs.send(JSON.stringify({ type: 'ready' }));
  assert.equal((await examinerPhoneReady).type, 'ready'); ok('examiner can initiate Third Eye QR signaling from the live dashboard');

  r = await call('POST', `/sessions/${caraSid}/monitor-capability`, {}, cara); const candidateCap = r.body.token;
  r = await call('POST', `/admin/sessions/${caraSid}/monitor-capability`, {}, ann); assert.equal(r.status, 403);
  r = await call('POST', `/admin/sessions/${caraSid}/monitor-capability`, {}, adm); const examinerCap = r.body.token;
  const candidateWs = await openWs(`${wsBase}/?role=monitor&cap=${candidateCap}`);
  const subscribeMsg = nextMessage(candidateWs);
  const examinerWs = await openWs(`${wsBase}/?role=monitor&cap=${examinerCap}&peerId=peer_demo_123`);
  assert.equal((await subscribeMsg).type, 'subscribe');
  const offerMsg = nextMessage(examinerWs); candidateWs.send(JSON.stringify({ type: 'offer', peerId: 'peer_demo_123', data: { type: 'offer', sdp: 'test-sdp' } }));
  assert.equal((await offerMsg).type, 'offer'); ok('examiner-only live monitoring authorization and signaling relay work');
  const monitorClosed = Promise.all([new Promise(resolve => candidateWs.once('close', resolve)), new Promise(resolve => examinerWs.once('close', resolve)), new Promise(resolve => examinerLaptopWs.once('close', resolve)), new Promise(resolve => examinerPhoneWs.once('close', resolve))]);
  r = await call('POST', `/admin/sessions/${caraSid}/terminate`, { reason: 'Repeated camera obstruction' }, adm); assert.equal(r.status, 200);
  await monitorClosed; laptopWs.close(); phoneWs.close();
  r = await call('PUT', `/sessions/${caraSid}/answers`, { answers: {} }, cara); assert.equal(r.status, 409);
  r = await call('POST', `/sessions/${caraSid}/submit`, { answers: {} }, cara); assert.equal(r.status, 409);
  r = await call('GET', `/sessions/${caraSid}`, null, cara); assert.equal(r.body.session.status, 'terminated'); assert.equal(typeof r.body.session.correct, 'number');
  r = await call('GET', '/admin/review-queue', null, adm); assert.ok(r.body.sessions.some(s => s.id === caraSid)); ok('termination closes the exam, preserves its graded record, and queues review');

  r = await call('POST', '/auth/register', { name: 'Inactive Candidate', email: 'inactive@x.com', password: 'password1' });
  const inactiveId = db.prepare("SELECT id FROM users WHERE email='inactive@x.com'").get().id;
  r = await call('PATCH', `/admin/candidates/${inactiveId}/status`, { active: false }, adm); assert.equal(r.status, 200);
  r = await call('POST', '/auth/login', { email: 'inactive@x.com', password: 'password1' }); assert.equal(r.status, 403); ok('examiner can deactivate a candidate and deactivated login is denied');

  // exam management
  r = await call('POST', '/admin/exams', { title: 'Bad', durationMinutes: 10, questions: [{ text: 'Q?', options: ['a', 'b'], answer: 5 }] }, adm); assert.equal(r.status, 400);
  r = await call('POST', '/admin/exams', { title: 'New exam', durationMinutes: 10, questions: [{ text: 'Pick a', options: ['a', 'b'], answer: 0 }] }, adm); assert.equal(r.status, 201); ok('examiner creates exam; invalid exam rejected');
  r = await call('PUT', `/admin/exams/${examId}`, { title: 'Renamed', durationMinutes: 10, questions: [{ text: 'Pick one', options: ['a', 'b'], answer: 0 }] }, adm); assert.equal(r.status, 409); ok('questions locked once students have attempted');
  r = await call('DELETE', `/admin/exams/${examId}`, null, adm); assert.equal(r.body.archived, true); ok('exam with attempts is archived, not deleted');

  // static frontend + security headers
  r = await fetch(base + '/'); assert.equal(r.status, 200); assert.ok((await r.text()).includes('Invigil'));
  assert.ok(r.headers.get('content-security-policy')); assert.ok(r.headers.get('permissions-policy').includes('camera=(self)')); ok('frontend served with CSP + camera permissions policy');

  srv.close(); console.log('\nAll checks passed.'); process.exit(0);
})().catch(e => { console.error('\nFAILED:', e); process.exit(1); });
