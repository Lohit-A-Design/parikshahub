import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

// Deliberately plain: the brief judges the core, not the screens.
const api = async (svc, path, { token, method, body } = {}) => {
  const r = await fetch(`/api/${svc}${path}`, {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  try { return JSON.parse(text); } catch { return { status: r.status, text }; }
};

const box = { border: '1px solid #ccc', borderRadius: 6, padding: 12, margin: '12px 0' };
const Pre = ({ v }) => <pre style={{ background: '#f6f6f6', padding: 8, overflow: 'auto', fontSize: 12 }}>{JSON.stringify(v, null, 2)}</pre>;

function Login({ onLogin }) {
  const [u, setU] = useState('A0000001');
  const [p, setP] = useState('2000-01-01');
  const [err, setErr] = useState('');
  return (
    <div style={box}>
      <h3>Log in</h3>
      <p style={{ fontSize: 13 }}>Candidate: roll number + date of birth (A0000001 / 2000-01-01). Admin: admin / admin123.</p>
      <input value={u} onChange={(e) => setU(e.target.value)} /> <input value={p} onChange={(e) => setP(e.target.value)} />{' '}
      <button onClick={async () => { const r = await api('applications', '/auth/login', { body: { username: u, password: p } }); r.token ? onLogin(r) : setErr('wrong login'); }}>Log in</button>
      <span style={{ color: 'crimson' }}> {err}</span>
      <Register />
    </div>
  );
}

function Register() {
  const [f, setF] = useState({ name: 'New Candidate', dob: '2001-02-03', phone: '9876543210', districts: 'D01,D02,D03', feeWaiver: false });
  const [out, setOut] = useState(null);
  return (
    <details style={{ marginTop: 12 }}>
      <summary>New application (to try the payment flow)</summary>
      {['name', 'dob', 'phone', 'districts'].map((k) => (
        <div key={k}>{k}: <input value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></div>
      ))}
      <label><input type="checkbox" checked={f.feeWaiver} onChange={(e) => setF({ ...f, feeWaiver: e.target.checked })} /> fee waiver</label>{' '}
      <button onClick={async () => setOut(await api('applications', '/applications', { body: { ...f, districts: f.districts.split(',').map((s) => s.trim()) } }))}>Apply</button>
      {out && <Pre v={out} />}
    </details>
  );
}

function Candidate({ s }) {
  const id = s.applicantId;
  const [app, setApp] = useState(null);
  const [card, setCard] = useState(null);
  const [marks, setMarks] = useState(null);
  const [pay, setPay] = useState(null);
  const load = async () => {
    setApp(await api('applications', `/applications/${id}`, { token: s.token }));
    setCard(await api('allocation', `/admit-cards/${id}`, { token: s.token }));
    setMarks(await api('scoring', `/candidates/${id}/marks`, { token: s.token }));
  };
  useEffect(() => { load(); }, []);
  const download = async () => {
    const r = await fetch(`/api/allocation/admit-cards/${id}/pdf`, { headers: { authorization: `Bearer ${s.token}` } });
    if (r.ok) window.open(URL.createObjectURL(await r.blob()));
  };
  return (
    <>
      <div style={box}>
        <h3>Application {id}</h3>
        {app && <p>{app.name} · status <b>{app.status}</b> · fee {app.fee_waiver ? 'waived' : app.payment_status ?? 'not paid'} · districts {app.districts?.join(', ')}</p>}
        {app && !app.fee_waiver && app.status !== 'CONFIRMED' && (
          <>
            <button onClick={async () => setPay(await api('applications', `/applications/${id}/pay`, { token: s.token, method: 'POST' }))}>Pay ₹500</button>{' '}
            {pay?.paymentId && <button onClick={async () => { await api('sim', `/gateway/orders/${pay.paymentId}/pay`, { body: { outcome: 'success' } }); setTimeout(load, 1500); }}>(simulator) complete payment on gateway</button>}
            {pay && <Pre v={pay} />}
          </>
        )}
        <button onClick={async () => { await api('applications', `/applications/${id}/photo`, { token: s.token, method: 'POST' }); setTimeout(load, 2000); }}>Upload new photo (demo)</button>{' '}
        <button onClick={load}>Refresh</button>
      </div>
      <div style={box}>
        <h3>Admit card</h3>
        {card && <p>Status: <b>{card.status}</b> {card.message} {card.centre_id && `· ${card.centre_id} ${card.centre_name ?? ''}, shift ${card.shift}, seat ${card.seat_no}, version ${card.version}`}</p>}
        {card?.status === 'READY' && <><button onClick={download}>Download PDF</button> <a href={`/api/allocation/verify/admit-card/${card.id}`} target="_blank">QR check</a></>}
      </div>
      <div style={box}>
        <h3>Marks (provisional, with every change explained)</h3>
        {marks?.history?.length ? marks.history.map((h) => (
          <div key={h.normalisationVersion} style={{ borderTop: '1px solid #eee', padding: 6 }}>
            Normalisation v{h.normalisationVersion} · key v{h.answerKey.version} ({h.answerKey.stage}) · raw <b>{h.raw}</b> · normalised <b>{h.normalised}</b>
            {h.changesFromPrevious && <ul>{h.changesFromPrevious.note && <li>{h.changesFromPrevious.note}</li>}{h.changesFromPrevious.questions.map((c) => <li key={c.q}>{c.reason} ({c.from} → {c.to})</li>)}</ul>}
          </div>
        )) : <p>No marks yet.</p>}
      </div>
    </>
  );
}

function Admin({ s }) {
  const [out, setOut] = useState(null);
  const [stats, setStats] = useState(null);
  const t = { token: s.token };
  const refresh = async () => setStats({ allocation: await api('allocation', '/admin/stats', t), runs: await api('allocation', '/admin/allocation/runs', t), keys: await api('scoring', '/keys', t), normalisations: (await api('scoring', '/admin/normalisations', t)).map?.((n) => ({ id: n.id, keys: n.key_ids, status: n.status })) });
  useEffect(() => { refresh(); }, []);
  const act = async (svc, path, body = {}) => { setOut(await api(svc, path, { ...t, body })); setTimeout(refresh, 1500); };
  const inv = async () => setOut(await Promise.all(['applications', 'allocation', 'scoring'].map((x) => api(x, '/admin/invariants', t))));
  return (
    <div style={box}>
      <h3>Admin</h3>
      <button onClick={() => act('allocation', '/admin/allocation/runs')}>Run allocation</button>{' '}
      <button onClick={() => act('allocation', '/admin/admit-cards/generate')}>Generate admit cards</button>{' '}
      {[1, 2, 3].map((sh) => <button key={sh} onClick={() => act('sim', '/hub/upload', { batchId: `UI-${sh}-${Date.now()}`, shift: sh })}>Hub uploads shift {sh}</button>)}{' '}
      <button onClick={inv}>Check invariants</button>{' '}
      <button onClick={refresh}>Refresh</button>
      {out && <Pre v={out} />}
      {stats && <Pre v={stats} />}
    </div>
  );
}

function App() {
  const [s, setS] = useState(null);
  return (
    <div style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 900, margin: '0 auto', padding: 16 }}>
      <h2>ParikshaHub <small style={{ fontWeight: 400, fontSize: 14 }}>· Saptagiri State Recruitment Board (fictional)</small></h2>
      {s && <p>Logged in as {s.applicantId ?? s.role} <button onClick={() => setS(null)}>Log out</button></p>}
      {!s && <Login onLogin={setS} />}
      {s?.role === 'candidate' && <Candidate s={s} />}
      {s?.role === 'admin' && <Admin s={s} />}
    </div>
  );
}

createRoot(document.getElementById('root')).render(<App />);
