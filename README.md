# InventoryKu Server

Aplikasi inventaris dengan database PostgreSQL, login sungguhan (password di-hash bcrypt, token JWT),
dan aturan hak akses yang dicek di server (bukan hanya di tampilan).

## Cara menjalankan (paling mudah: Docker)

1. Pasang Docker di komputer/VPS Anda.
2. Salin `.env.example` menjadi `.env`, lalu isi tiga nilainya:
   - `DB_PASSWORD`   password database
   - `JWT_SECRET`    teks acak panjang (minimal 16 karakter)
   - `ADMIN_PASSWORD` password awal akun `admin`
3. Jalankan:
   ```
   docker compose up -d --build
   ```
4. Buka `http://ALAMAT-SERVER:3000`, login dengan `admin` dan password dari `.env`.
5. Di menu Pengaturan: tambah pengguna Staf dan pilih gudang untuk masing-masing.

Tanpa Docker: pasang Node.js 18+ dan PostgreSQL, buat database kosong, lalu
`npm install` dan `DATABASE_URL=postgres://user:pass@host/db JWT_SECRET=... ADMIN_PASSWORD=... node server.js`.

## Hak akses (dicek di server)
- **Admin**: semua gudang, kelola barang/gudang/kategori/pengguna, edit/hapus transaksi, setujui request, backup/restore, reset database.
- **Staf**: hanya gudang yang ditugaskan + Gudang WO. Data gudang lain tidak dikirim ke browser Staf.
- Stok tidak bisa minus (dijaga database) dan setiap transaksi atomik, jadi dua orang yang input bersamaan aman.

## Penting sebelum dipakai sungguhan
- Pasang HTTPS (misalnya Caddy, Nginx, atau Cloudflare di depan port 3000). Tanpa HTTPS password terkirim tanpa enkripsi.
- Backup database berkala: `docker compose exec db pg_dump -U inventoryku inventoryku > backup.sql`
  (selain tombol Backup di aplikasi).
- Jangan buka port database (5432) ke internet. Pada konfigurasi ini port tersebut tidak dibuka.

## Struktur
- `server.js` API dan aturan bisnis, `schema.sql` tabel database, `public/index.html` tampilan.
