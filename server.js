'use strict';
const express = require('express'), { Pool } = require('pg'), jwt = require('jsonwebtoken'), bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit'), path = require('path'), fs = require('fs');

const SECRET = process.env.JWT_SECRET || '';
if (SECRET.length < 16) { console.error('JWT_SECRET wajib diisi (minimal 16 karakter). Lihat .env.example'); process.exit(1); }
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const TZ = +(process.env.TZ_OFFSET_HOURS || 7);
const now = () => new Date(Date.now() + TZ * 36e5).toISOString().slice(0, 16).replace('T', ' ');
const uid = () => Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);

class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }
const bad = (m, s = 400) => { throw new HttpError(s, m); };
const h = fn => async (req, res) => {
  try { await fn(req, res); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    if (e.code == '23514') return res.status(400).json({ error: 'Stok tidak mencukupi' });
    if (e.code == '23505') return res.status(409).json({ error: 'Data sudah ada' });
    if (e.code == '23503') return res.status(400).json({ error: 'Data masih dipakai data lain' });
    console.error(e); res.status(500).json({ error: 'Kesalahan server' });
  }
};
async function tx(fn) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
}

/* ---------- auth & hak akses ---------- */
async function auth(req, res, next) {
  try {
    const t = (req.headers.authorization || '').replace(/^Bearer /, '');
    const p = jwt.verify(t, SECRET);
    const r = await pool.query('SELECT username u, role r, gudang_id g FROM users WHERE username=$1', [p.u]);
    if (!r.rowCount) throw 0;
    req.user = r.rows[0]; next();
  } catch (e) { res.status(401).json({ error: 'Sesi berakhir, silakan login ulang' }); }
}
const adminOnly = (req, res, next) => req.user.r == 'Admin' ? next() : res.status(403).json({ error: 'Hanya Admin yang boleh melakukan ini' });
// Admin: semua gudang (null). Staf: gudang yang ditugaskan + gudang WO.
async function allowed(c, u) {
  if (u.r == 'Admin') return null;
  const r = await c.query('SELECT id FROM gudang WHERE wo OR id=$1', [u.g || '']);
  return r.rows.map(x => x.id);
}
const okG = (al, g) => !al || (!!g && al.includes(g));

/* ---------- logika stok (atomik di dalam transaksi database) ---------- */
async function addStok(c, b, g, delta) {
  await c.query('INSERT INTO stok(barang_id,gudang_id,qty) VALUES($1,$2,$3) ON CONFLICT(barang_id,gudang_id) DO UPDATE SET qty=stok.qty+EXCLUDED.qty', [b, g, delta]);
}
async function move(c, t, s) {
  if (t.tipe != 'masuk') await addStok(c, t.b, t.a, -s * t.q);
  if (t.tipe != 'keluar') await addStok(c, t.b, t.d, s * t.q);
}
async function createTrx(c, u, al, p) {
  let { tipe, b, a, d, tgl } = p; const q = +p.q;
  if (!(q > 0) || !isFinite(q)) bad('Jumlah harus lebih dari 0');
  if (!['masuk', 'keluar', 'mutasi', 'wo'].includes(tipe)) bad('Jenis transaksi tidak valid');
  if (tipe == 'wo') { const w = await c.query('SELECT id FROM gudang WHERE wo LIMIT 1'); d = w.rows[0].id; tipe = 'mutasi'; }
  if (!(await c.query('SELECT 1 FROM barang WHERE id=$1', [b])).rowCount) bad('Barang tidak ditemukan', 404);
  if (tipe != 'masuk') { if (!a) bad('Gudang asal wajib diisi'); if (!okG(al, a)) bad('Tidak punya akses ke gudang asal', 403); } else a = null;
  if (tipe != 'keluar') { if (!d) bad('Gudang tujuan wajib diisi'); if (!okG(al, d)) bad('Tidak punya akses ke gudang tujuan', 403); } else d = null;
  if (tipe == 'mutasi' && a == d) bad('Gudang asal dan tujuan harus berbeda');
  const ids = [a, d].filter(Boolean);
  if ((await c.query('SELECT id FROM gudang WHERE id=ANY($1)', [ids])).rowCount != ids.length) bad('Gudang tidak ditemukan', 404);
  await move(c, { tipe, b, a, d, q }, 1);
  const id = uid();
  await c.query('INSERT INTO trx(id,tgl,tipe,barang_id,asal,tujuan,qty,alasan,catatan,oleh) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
    [id, tgl || now(), tipe, b, a, d, q, p.r || null, p.c || null, u.u]);
  return id;
}
async function newSku(c, kat) {
  const pre = kat.replace(/[^a-z]/gi, '').slice(0, 2).toUpperCase() || 'XX';
  let n = +(await c.query('SELECT count(*) FROM barang WHERE kat=$1', [kat])).rows[0].count + 1;
  for (;;) { const s = pre + '-' + String(n).padStart(3, '0'); if (!(await c.query('SELECT 1 FROM barang WHERE sku=$1', [s])).rowCount) return s; n++; }
}

/* ---------- state (bentuk data sama dengan yang dipakai tampilan) ---------- */
async function state(c, u) {
  const al = await allowed(c, u), ok = g => okG(al, g);
  const q = s => c.query(s).then(r => r.rows);
  const g = await q('SELECT id,nama,wo FROM gudang ORDER BY nama'), k = await q('SELECT nama FROM kategori ORDER BY nama'),
    b = await q('SELECT * FROM barang ORDER BY nama'), s = await q('SELECT * FROM stok'),
    t = await q('SELECT * FROM trx ORDER BY tgl DESC,id'), r = await q('SELECT * FROM req ORDER BY tgl DESC,id'),
    rs = await q('SELECT * FROM resep ORDER BY nama'), o = await q('SELECT * FROM opname ORDER BY tgl DESC,id');
  const stk = {}; s.forEach(x => { if (ok(x.gudang_id)) (stk[x.barang_id] = stk[x.barang_id] || {})[x.gudang_id] = +x.qty; });
  return {
    gudang: g.filter(x => ok(x.id)), kategori: k.map(x => x.nama),
    barang: b.map(x => ({ id: x.id, sku: x.sku, nama: x.nama, kat: x.kat, unit: x.unit, min: +x.min, harga: +x.harga, stok: stk[x.id] || {} })),
    trx: t.filter(x => ok(x.asal) || ok(x.tujuan)).map(x => ({ id: x.id, tgl: x.tgl, tipe: x.tipe, b: x.barang_id, a: x.asal || '', d: x.tujuan || '', q: +x.qty, by: x.oleh, r: x.alasan || undefined, c: x.catatan || undefined })),
    req: r.filter(x => ok(x.gudang_id)).map(x => ({ id: x.id, tgl: x.tgl, b: x.barang_id, d: x.gudang_id, q: +x.qty, n: x.catatan || '', s: x.status, rn: x.catatan_tolak || '' })),
    resep: rs.map(x => ({ id: x.id, n: x.nama, h: +x.hasil, items: x.items })),
    opname: o.filter(x => ok(x.gudang_id)).map(x => ({ id: x.id, tgl: x.tgl, g: x.gudang_id, b: x.barang_id, s: +x.sistem, f: +x.fisik, sel: +x.selisih, by: x.oleh })),
  };
}

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/login', rateLimit({ windowMs: 15 * 60e3, max: 30 }), h(async (req, res) => {
  const { username = '', password = '' } = req.body || {};
  const r = await pool.query('SELECT * FROM users WHERE username=$1', [String(username).trim().toLowerCase()]);
  if (!r.rowCount || !(await bcrypt.compare(String(password), r.rows[0].pass_hash))) bad('Username atau password salah', 401);
  res.json({ token: jwt.sign({ u: r.rows[0].username }, SECRET, { expiresIn: '12h' }) });
}));

app.get('/api/state', auth, h(async (req, res) => {
  const d = await state(pool, req.user);
  d.me = req.user;
  if (req.user.r == 'Admin') d.users = (await pool.query('SELECT username u, role r, gudang_id g FROM users ORDER BY username')).rows;
  res.json(d);
}));

/* transaksi */
app.post('/api/trx', auth, h(async (req, res) => {
  const id = await tx(async c => createTrx(c, req.user, await allowed(c, req.user), req.body));
  res.json({ id });
}));
app.put('/api/trx/:id', auth, adminOnly, h(async (req, res) => {
  const q = +req.body.q; if (!(q > 0)) bad('Jumlah harus lebih dari 0');
  await tx(async c => {
    const t = (await c.query('SELECT * FROM trx WHERE id=$1 FOR UPDATE', [req.params.id])).rows[0];
    if (!t) bad('Transaksi tidak ditemukan', 404); if (t.tipe == 'opname') bad('Transaksi opname tidak bisa diubah');
    const m = { tipe: t.tipe, b: t.barang_id, a: t.asal, d: t.tujuan };
    await move(c, { ...m, q: +t.qty }, -1); await move(c, { ...m, q }, 1);
    await c.query('UPDATE trx SET qty=$2 WHERE id=$1', [t.id, q]);
  });
  res.json({ ok: 1 });
}));
app.delete('/api/trx/:id', auth, adminOnly, h(async (req, res) => {
  await tx(async c => {
    const t = (await c.query('SELECT * FROM trx WHERE id=$1 FOR UPDATE', [req.params.id])).rows[0];
    if (!t) bad('Transaksi tidak ditemukan', 404); if (t.tipe == 'opname') bad('Transaksi opname tidak bisa dihapus');
    await move(c, { tipe: t.tipe, b: t.barang_id, a: t.asal, d: t.tujuan, q: +t.qty }, -1);
    await c.query('DELETE FROM trx WHERE id=$1', [t.id]);
  });
  res.json({ ok: 1 });
}));

/* stok opname */
app.post('/api/opname', auth, h(async (req, res) => {
  const { g, b } = req.body, F = +req.body.f; if (!(F >= 0)) bad('Jumlah fisik tidak valid');
  await tx(async c => {
    const al = await allowed(c, req.user); if (!okG(al, g)) bad('Tidak punya akses ke gudang ini', 403);
    if (!(await c.query('SELECT 1 FROM gudang WHERE id=$1', [g])).rowCount || !(await c.query('SELECT 1 FROM barang WHERE id=$1', [b])).rowCount) bad('Data tidak ditemukan', 404);
    const cur = await c.query('SELECT qty FROM stok WHERE barang_id=$1 AND gudang_id=$2 FOR UPDATE', [b, g]);
    const s = cur.rowCount ? +cur.rows[0].qty : 0, d = F - s, tgl = now();
    await c.query('INSERT INTO stok(barang_id,gudang_id,qty) VALUES($1,$2,$3) ON CONFLICT(barang_id,gudang_id) DO UPDATE SET qty=$3', [b, g, F]);
    if (d) await c.query("INSERT INTO trx(id,tgl,tipe,barang_id,asal,tujuan,qty,oleh) VALUES($1,$2,'opname',$3,NULL,$4,$5,$6)", [uid(), tgl, b, g, d, req.user.u]);
    await c.query('INSERT INTO opname(id,tgl,gudang_id,barang_id,sistem,fisik,selisih,oleh) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [uid(), tgl, g, b, s, F, d, req.user.u]);
  });
  res.json({ ok: 1 });
}));

/* request barang */
app.post('/api/req', auth, h(async (req, res) => {
  const { b, d, n } = req.body, q = +req.body.q; if (!(q > 0)) bad('Jumlah harus lebih dari 0');
  const al = await allowed(pool, req.user); if (!okG(al, d)) bad('Tidak punya akses ke gudang ini', 403);
  await pool.query('INSERT INTO req(id,tgl,barang_id,gudang_id,qty,catatan,oleh) VALUES($1,$2,$3,$4,$5,$6,$7)', [uid(), now(), b, d, q, n || null, req.user.u]);
  res.json({ ok: 1 });
}));
app.post('/api/req/:id/approve', auth, adminOnly, h(async (req, res) => {
  await tx(async c => {
    const r = (await c.query("SELECT * FROM req WHERE id=$1 AND status='pending' FOR UPDATE", [req.params.id])).rows[0];
    if (!r) bad('Request tidak ditemukan atau sudah diproses', 404);
    await addStok(c, r.barang_id, r.gudang_id, +r.qty);
    await c.query("INSERT INTO trx(id,tgl,tipe,barang_id,asal,tujuan,qty,catatan,oleh) VALUES($1,$2,'masuk',$3,NULL,$4,$5,'Request disetujui',$6)", [uid(), now(), r.barang_id, r.gudang_id, r.qty, req.user.u]);
    await c.query("UPDATE req SET status='approved' WHERE id=$1", [r.id]);
  });
  res.json({ ok: 1 });
}));
app.post('/api/req/:id/reject', auth, adminOnly, h(async (req, res) => {
  const r = await pool.query("UPDATE req SET status='rejected',catatan_tolak=$2 WHERE id=$1 AND status='pending'", [req.params.id, req.body.rn || null]);
  if (!r.rowCount) bad('Request tidak ditemukan atau sudah diproses', 404);
  res.json({ ok: 1 });
}));

/* barang */
app.post('/api/barang', auth, adminOnly, h(async (req, res) => {
  const { nama, kat, unit, min, harga } = req.body; if (!String(nama || '').trim()) bad('Nama barang wajib diisi');
  await tx(async c => {
    await c.query('INSERT INTO kategori(nama) VALUES($1) ON CONFLICT DO NOTHING', [kat]);
    await c.query('INSERT INTO barang(id,sku,nama,kat,unit,min,harga) VALUES($1,$2,$3,$4,$5,$6,$7)', [uid(), await newSku(c, kat), String(nama).trim(), kat, unit || 'pcs', +min || 0, +harga || 0]);
  });
  res.json({ ok: 1 });
}));
app.put('/api/barang/:id', auth, adminOnly, h(async (req, res) => {
  const { nama, kat, unit, min, harga } = req.body; if (!String(nama || '').trim()) bad('Nama barang wajib diisi');
  const r = await pool.query('UPDATE barang SET nama=$2,kat=$3,unit=$4,min=$5,harga=$6 WHERE id=$1', [req.params.id, String(nama).trim(), kat, unit || 'pcs', +min || 0, +harga || 0]);
  if (!r.rowCount) bad('Barang tidak ditemukan', 404); res.json({ ok: 1 });
}));
app.delete('/api/barang/:id', auth, adminOnly, h(async (req, res) => {
  const id = req.params.id;
  const used = await pool.query(`SELECT (EXISTS(SELECT 1 FROM trx WHERE barang_id=$1) OR EXISTS(SELECT 1 FROM req WHERE barang_id=$1) OR EXISTS(SELECT 1 FROM resep WHERE items::text LIKE '%"'||$1||'"%')) u`, [id]);
  if (used.rows[0].u) bad('Barang punya riwayat transaksi/request/resep, tidak bisa dihapus');
  await pool.query('DELETE FROM barang WHERE id=$1', [id]); res.json({ ok: 1 });
}));

/* gudang & kategori */
app.post('/api/gudang', auth, adminOnly, h(async (req, res) => {
  const n = String(req.body.nama || '').trim(); if (!n) bad('Nama gudang wajib diisi');
  await pool.query('INSERT INTO gudang(id,nama) VALUES($1,$2)', ['g' + uid(), n]); res.json({ ok: 1 });
}));
app.delete('/api/gudang/:id', auth, adminOnly, h(async (req, res) => {
  await tx(async c => {
    const g = (await c.query('SELECT * FROM gudang WHERE id=$1', [req.params.id])).rows[0]; if (!g) bad('Gudang tidak ditemukan', 404);
    if (g.wo) bad('Gudang WO tidak bisa dihapus');
    if (+(await c.query('SELECT COALESCE(SUM(qty),0) s FROM stok WHERE gudang_id=$1', [g.id])).rows[0].s > 0) bad('Gudang masih berisi stok');
    await c.query('DELETE FROM stok WHERE gudang_id=$1', [g.id]); await c.query('DELETE FROM gudang WHERE id=$1', [g.id]);
  });
  res.json({ ok: 1 });
}));
app.post('/api/kategori', auth, adminOnly, h(async (req, res) => {
  const n = String(req.body.nama || '').trim().toLowerCase(); if (!n) bad('Nama kategori wajib diisi');
  await pool.query('INSERT INTO kategori(nama) VALUES($1) ON CONFLICT DO NOTHING', [n]); res.json({ ok: 1 });
}));
app.delete('/api/kategori/:nama', auth, adminOnly, h(async (req, res) => {
  if ((await pool.query('SELECT 1 FROM barang WHERE kat=$1', [req.params.nama])).rowCount) bad('Kategori masih dipakai barang');
  await pool.query('DELETE FROM kategori WHERE nama=$1', [req.params.nama]); res.json({ ok: 1 });
}));

/* resep */
app.post('/api/resep', auth, h(async (req, res) => {
  const { n, h: hasil, items } = req.body; if (!String(n || '').trim() || !Array.isArray(items) || !items.length) bad('Isi nama resep dan minimal 1 bahan');
  await pool.query('INSERT INTO resep(id,nama,hasil,items) VALUES($1,$2,$3,$4)', [uid(), String(n).trim(), +hasil || 1, JSON.stringify(items.map(x => ({ b: x.b, q: +x.q })))]);
  res.json({ ok: 1 });
}));
app.delete('/api/resep/:id', auth, adminOnly, h(async (req, res) => { await pool.query('DELETE FROM resep WHERE id=$1', [req.params.id]); res.json({ ok: 1 }); }));

/* pengguna */
app.post('/api/users', auth, adminOnly, h(async (req, res) => {
  const u = String(req.body.username || '').trim().toLowerCase(), p = String(req.body.password || ''), role = req.body.role == 'Admin' ? 'Admin' : 'Staf';
  if (!/^[a-z0-9._-]{3,30}$/.test(u)) bad('Username 3-30 karakter (huruf kecil, angka, titik, strip, garis bawah)');
  if (p.length < 6) bad('Password minimal 6 karakter');
  await pool.query('INSERT INTO users(username,pass_hash,role,gudang_id) VALUES($1,$2,$3,$4)', [u, await bcrypt.hash(p, 10), role, req.body.gudang || null]);
  res.json({ ok: 1 });
}));
app.put('/api/users/:u', auth, adminOnly, h(async (req, res) => {
  await pool.query('UPDATE users SET gudang_id=$2 WHERE username=$1', [req.params.u, req.body.gudang || null]); res.json({ ok: 1 });
}));
app.delete('/api/users/:u', auth, adminOnly, h(async (req, res) => {
  if (req.params.u == req.user.u) bad('Tidak bisa menghapus akun sendiri');
  await pool.query('DELETE FROM users WHERE username=$1', [req.params.u]); res.json({ ok: 1 });
}));
app.post('/api/password', auth, h(async (req, res) => {
  const p = String(req.body.password || ''); if (p.length < 6) bad('Password minimal 6 karakter');
  await pool.query('UPDATE users SET pass_hash=$2 WHERE username=$1', [req.user.u, await bcrypt.hash(p, 10)]); res.json({ ok: 1 });
}));

/* impor Excel (baris sudah dibaca oleh tampilan, kunci kolom huruf kecil) */
app.post('/api/import/barang', auth, h(async (req, res) => {
  const rows = Array.isArray(req.body.rows) ? req.body.rows : []; let baru = 0, upd = 0;
  await tx(async c => {
    const al = await allowed(c, req.user), adm = req.user.r == 'Admin', gs = (await c.query('SELECT id,nama FROM gudang')).rows;
    for (const r of rows) {
      const n = String(r.barang || r.nama || '').trim(); if (!n) continue;
      let b = (await c.query('SELECT id FROM barang WHERE lower(nama)=lower($1)', [n])).rows[0];
      const kat = String(r.kategori || '').trim().toLowerCase();
      const has = k => r[k] !== undefined && r[k] !== '';
      if (!b) {
        if (!adm) continue;
        const k = kat || 'umum'; await c.query('INSERT INTO kategori(nama) VALUES($1) ON CONFLICT DO NOTHING', [k]);
        const id = uid();
        await c.query('INSERT INTO barang(id,sku,nama,kat,unit,min,harga) VALUES($1,$2,$3,$4,$5,$6,$7)', [id, String(r.sku || '').trim() || await newSku(c, k), n, k, String(r.satuan || 'pcs'), +r.minimum || 0, +r.harga || 0]);
        b = { id }; baru++;
      } else {
        if (adm) {
          if (kat) await c.query('INSERT INTO kategori(nama) VALUES($1) ON CONFLICT DO NOTHING', [kat]);
          await c.query('UPDATE barang SET kat=COALESCE($2,kat),unit=COALESCE($3,unit),min=COALESCE($4,min),harga=COALESCE($5,harga) WHERE id=$1',
            [b.id, kat || null, has('satuan') ? String(r.satuan) : null, has('minimum') ? +r.minimum || 0 : null, has('harga') ? +r.harga || 0 : null]);
        }
        upd++;
      }
      for (const g of gs) { const v = r[g.nama.toLowerCase()]; if (v !== undefined && v !== '' && okG(al, g.id))
        await c.query('INSERT INTO stok(barang_id,gudang_id,qty) VALUES($1,$2,$3) ON CONFLICT(barang_id,gudang_id) DO UPDATE SET qty=$3', [b.id, g.id, Math.max(0, +v || 0)]); }
    }
  });
  res.json({ baru, update: upd });
}));
app.post('/api/import/trx', auth, h(async (req, res) => {
  const rows = Array.isArray(req.body.rows) ? req.body.rows : []; let ok = 0, badN = 0;
  const gs = (await pool.query('SELECT id,nama FROM gudang')).rows, gid = n => (gs.find(g => g.nama.toLowerCase() == String(n || '').trim().toLowerCase()) || {}).id;
  for (const r of rows) {
    try {
      await tx(async c => {
        const b = (await c.query('SELECT id FROM barang WHERE lower(nama)=lower($1)', [String(r.barang || '').trim()])).rows[0]; if (!b) bad('x');
        const j = String(r.jenis || '').trim().toLowerCase(); if (!['masuk', 'keluar', 'mutasi'].includes(j)) bad('x');
        await createTrx(c, req.user, await allowed(c, req.user), { tipe: j, b: b.id, a: gid(r.asal), d: gid(r.tujuan), q: r.jumlah, r: r.alasan || null, c: r.catatan || null, tgl: r.waktu ? String(r.waktu).slice(0, 16) : null });
      }); ok++;
    } catch (e) { badN++; }
  }
  res.json({ ok, bad: badN });
}));

/* backup & restore (Admin) */
app.get('/api/backup', auth, adminOnly, h(async (req, res) => { res.json(await state(pool, req.user)); }));
app.post('/api/restore', auth, adminOnly, h(async (req, res) => {
  const d = req.body || {};
  for (const k of ['gudang', 'kategori', 'barang', 'trx']) if (!Array.isArray(d[k])) bad('File backup tidak valid');
  await tx(async c => {
    for (const t of ['stok', 'opname', 'req', 'trx', 'resep', 'barang', 'kategori', 'gudang']) await c.query('DELETE FROM ' + t);
    for (const g of d.gudang) await c.query('INSERT INTO gudang(id,nama,wo) VALUES($1,$2,$3)', [g.id, g.nama, !!g.wo]);
    if (!(await c.query('SELECT 1 FROM gudang WHERE wo')).rowCount) await c.query("INSERT INTO gudang(id,nama,wo) VALUES('gwo','Gudang WO',true) ON CONFLICT DO NOTHING");
    for (const k of d.kategori) await c.query('INSERT INTO kategori(nama) VALUES($1) ON CONFLICT DO NOTHING', [k]);
    for (const b of d.barang) {
      await c.query('INSERT INTO kategori(nama) VALUES($1) ON CONFLICT DO NOTHING', [b.kat]);
      await c.query('INSERT INTO barang(id,sku,nama,kat,unit,min,harga) VALUES($1,$2,$3,$4,$5,$6,$7)', [b.id, b.sku, b.nama, b.kat, b.unit || 'pcs', +b.min || 0, +b.harga || 0]);
      for (const g in (b.stok || {})) if ((await c.query('SELECT 1 FROM gudang WHERE id=$1', [g])).rowCount) await c.query('INSERT INTO stok(barang_id,gudang_id,qty) VALUES($1,$2,$3)', [b.id, g, Math.max(0, +b.stok[g] || 0)]);
    }
    for (const t of d.trx) await c.query('INSERT INTO trx(id,tgl,tipe,barang_id,asal,tujuan,qty,alasan,catatan,oleh) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [t.id || uid(), t.tgl, t.tipe, t.b, t.a || null, t.d || null, t.q, t.r || null, t.c || null, t.by || null]);
    for (const r of d.req || []) await c.query('INSERT INTO req(id,tgl,barang_id,gudang_id,qty,catatan,status,catatan_tolak) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [r.id || uid(), r.tgl, r.b, r.d, r.q, r.n || null, r.s || 'pending', r.rn || null]);
    for (const r of d.resep || []) await c.query('INSERT INTO resep(id,nama,hasil,items) VALUES($1,$2,$3,$4)', [r.id || uid(), r.n, r.h || 1, JSON.stringify(r.items || [])]);
    for (const o of d.opname || []) await c.query('INSERT INTO opname(id,tgl,gudang_id,barang_id,sistem,fisik,selisih,oleh) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [o.id || uid(), o.tgl, o.g, o.b, o.s, o.f, o.sel, o.by || null]);
  });
  res.json({ ok: 1 });
}));

/* reset database (Admin): hapus semua data kecuali akun pengguna */
const SAMPLE = {
  gudang: [['g1', 'Gudang Pusat Jakarta'], ['g2', 'Gudang Logistik Surabaya'], ['g3', 'Gudang Transit Bandung']],
  kategori: ['keringan', 'bahan mentah', 'bahan proses', 'kebersihan', 'kemasan', 'sayur', 'atk'],
  barang: [['Tepung Terigu', 'bahan mentah', 'kg', 100, [450, 120, 0]], ['Gula Pasir', 'bahan mentah', 'kg', 50, [80, 30, 10]], ['Minyak Goreng', 'bahan mentah', 'liter', 40, [60, 20, 5]],
    ['Kardus Kemasan', 'kemasan', 'pcs', 200, [500, 150, 40]], ['Sabun Cuci', 'kebersihan', 'botol', 10, [25, 8, 0]], ['Bawang Merah', 'sayur', 'kg', 15, [20, 10, 2]],
    ['Kertas A4', 'atk', 'rim', 5, [12, 4, 0]], ['Kerupuk Kering', 'keringan', 'pak', 20, [60, 25, 10]]],
};
app.post('/api/reset', auth, adminOnly, h(async (req, res) => {
  if (req.body.confirm !== 'RESET') bad('Konfirmasi tidak sesuai');
  const contoh = req.body.mode == 'contoh';
  await tx(async c => {
    for (const t of ['stok', 'opname', 'req', 'trx', 'resep', 'barang', 'kategori', 'gudang']) await c.query('DELETE FROM ' + t);
    await c.query("INSERT INTO gudang(id,nama,wo) VALUES('gwo','Gudang WO',true)");
    if (contoh) {
      for (const [id, n] of SAMPLE.gudang) await c.query('INSERT INTO gudang(id,nama) VALUES($1,$2)', [id, n]);
      for (const k of SAMPLE.kategori) await c.query('INSERT INTO kategori(nama) VALUES($1)', [k]);
      for (const [nama, kat, unit, min, st] of SAMPLE.barang) {
        const id = uid();
        await c.query('INSERT INTO barang(id,sku,nama,kat,unit,min,harga) VALUES($1,$2,$3,$4,$5,$6,0)', [id, await newSku(c, kat), nama, kat, unit, min]);
        for (let i = 0; i < 3; i++) await c.query('INSERT INTO stok(barang_id,gudang_id,qty) VALUES($1,$2,$3)', [id, SAMPLE.gudang[i][0], st[i]]);
      }
    }
    await c.query('UPDATE users SET gudang_id=NULL WHERE gudang_id IS NOT NULL AND gudang_id NOT IN (SELECT id FROM gudang)');
  });
  res.json({ ok: 1 });
}));

/* ---------- start ---------- */
async function init() {
  await pool.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  if (!(await pool.query('SELECT 1 FROM users LIMIT 1')).rowCount) {
    const pw = process.env.ADMIN_PASSWORD || 'admin123';
    await pool.query("INSERT INTO users(username,pass_hash,role) VALUES('admin',$1,'Admin')", [await bcrypt.hash(pw, 10)]);
    console.log('Akun admin dibuat. Username: admin' + (process.env.ADMIN_PASSWORD ? '' : ' | Password: admin123 (SEGERA GANTI!)'));
  }
  if (!(await pool.query('SELECT 1 FROM gudang LIMIT 1')).rowCount) {
    await pool.query("INSERT INTO gudang(id,nama,wo) VALUES('gwo','Gudang WO',true),('g1','Gudang Utama',false)");
    for (const k of ['keringan', 'bahan mentah', 'bahan proses', 'kebersihan', 'kemasan', 'sayur', 'atk']) await pool.query('INSERT INTO kategori(nama) VALUES($1) ON CONFLICT DO NOTHING', [k]);
  }
}
init().then(() => app.listen(process.env.PORT || 3000, () => console.log('InventoryKu berjalan di port ' + (process.env.PORT || 3000))))
  .catch(e => { console.error('Gagal start:', e.message); process.exit(1); });
