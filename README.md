# WA-API (GOWA + Thin API Wrapper)

Service standalone ringan untuk **WhatsApp Outbound Notification** menggunakan `aldinokemal/go-whatsapp-web-multidevice` (GOWA) di belakang thin API wrapper Node 22 (zero dependencies) dengan:
- Autentikasi `X-API-Key`
- Serial Anti-Ban Queue + Random Delay (`2500–6000ms`)
- Normalisasi nomor Indonesia (`08...` / `+62...` → `62...@s.whatsapp.net`)
- Kontrol penuh sesi WhatsApp (`GET /status`, `GET /login/qr`, `POST /reconnect`, `POST /logout`) untuk dikendalikan dari Risewise Control Center
- Alert opsional ke Discord jika pengiriman gagal

## Deploy di Dokploy (Compose Service)

1. Push folder `wa-api/` ini ke repository Git terpisah (karena di-ignore oleh repo utama Risewise).
2. Di Dokploy, buat service baru bertipe **Compose**, arahkan ke repo `wa-api`.
3. Isi Environment Variables (lihat `.env.example`):
   - `WA_API_KEY` (wajib, buat string acak yang kuat)
   - `GOWA_BASIC_AUTH` (format `user:pass`)
   - `ANTI_BAN_MIN_DELAY_MS=2500`
   - `ANTI_BAN_MAX_DELAY_MS=6000`
   - `DISCORD_WEBHOOK_URL` (opsional)
4. Hubungkan domain (misal `wa-api.domainkamu.com`) ke service **`wa-api`** port **`3001`**. Service `gowa` tidak perlu diekspos ke publik.
5. Di **Risewise Control Center → Services → Messaging & Notif**, masukkan Base URL `https://wa-api.domainkamu.com` dan `WA_API_KEY`, lalu klik **Login dengan QR**.

## Endpoint API

Semua endpoint selain `/health` wajib menyertakan header `X-API-Key: <WA_API_KEY>`.

| Method | Path | Fungsi |
| :--- | :--- | :--- |
| `GET` | `/health` | Healthcheck publik (Dokploy) |
| `GET` | `/status` | Cek status koneksi WA, daftar device, dan panjang antrean |
| `GET` | `/login/qr` | Ambil QR login dalam format base64 `data:image/png;base64,...` |
| `POST` | `/reconnect` | Reconnect sesi GOWA |
| `POST` | `/logout` | Logout sesi WhatsApp |
| `POST` | `/send` | Kirim pesan teks via antrean anti-ban |

### Contoh Kirim Pesan
```bash
curl -X POST https://wa-api.domainkamu.com/send \
  -H "Content-Type: application/json" \
  -H "X-API-Key: YOUR_WA_API_KEY" \
  -d '{
    "phone": "081234567890",
    "message": "Halo Budi, pembayaran INV-001 sebesar Rp50.000 berhasil!"
  }'
```
