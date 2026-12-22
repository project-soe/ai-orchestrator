# AI Orchestrator

AI Orchestrator adalah supervisor CLI untuk menjalankan coding agent pada sebuah workspace, menyimpan jejak pekerjaan, membuat checkpoint, dan mengatur perpindahan agent (*failover*) dengan persetujuan eksplisit.

Tujuannya bukan menggantikan Claude Code atau Codex. AI Orchestrator mengatur **kapan agent dijalankan, bagaimana progresnya dicatat, dan apa yang terjadi ketika agent utama mencapai batas penggunaan**.

> Status proyek: masih dalam tahap pengembangan. Jalur yang saat ini diimplementasikan adalah Claude Code melalui FreeLLMAPI sebagai agent utama dan OpenAI Codex CLI dengan autentikasi langganannya sendiri sebagai kandidat failover. Gemini CLI dan OpenCode tercantum di konfigurasi, tetapi runner-nya belum diaktifkan.

## Manfaat dan kegunaan

- **Satu perintah untuk memulai tugas.** Jalankan `ai run` untuk mengirim instruksi ke agent pada folder proyek yang dipilih.
- **Routing API terlebih dahulu.** Konfigurasi bawaan menjalankan Claude Code melalui gateway FreeLLMAPI.
- **Failover yang meminta izin.** Ketika kegagalan terdeteksi sebagai quota/usage limit, Orchestrator dapat menawarkan perpindahan ke Codex. Mode bawaan adalah `confirm`; tidak berpindah diam-diam.
- **Checkpoint sebelum berpindah.** Prompt, workspace, agent, waktu, status Git, ringkasan diff, dan keluaran terakhir disimpan sebagai checkpoint di SQLite.
- **Riwayat dan status tugas.** Perintah status dan tasks membantu melihat konfigurasi serta pekerjaan yang pernah dijalankan.
- **Perlindungan penulisan bersamaan.** Lock per workspace mencegah dua tugas produksi AI Orchestrator berjalan bersamaan pada workspace yang sama.
- **Tidak membuang perubahan secara otomatis.** Orchestrator tidak menjalankan reset/revert otomatis ketika failover. Agent pengganti diberi instruksi untuk memeriksa dan mempertahankan perubahan yang sudah ada.

## Gambaran alur kerja

1. Kamu menjalankan `ai run [workspace] "instruksi"`.
2. Agent utama menjalankan tugas pada workspace.
3. Hasil dan informasi Git dicatat sebagai checkpoint.
4. Jika agent gagal, Orchestrator mengklasifikasikan kegagalan.
5. Kegagalan autentikasi, jaringan sementara, dan kegagalan yang tidak terklasifikasi tidak otomatis memicu failover.
6. Jika terdeteksi quota/usage limit dan Codex tersedia, Orchestrator meminta persetujuan.
7. Jika disetujui, checkpoint diteruskan sebagai konteks ke Codex.
8. Status tugas dan event dicatat di SQLite.

## Persyaratan

- Linux, macOS, atau lingkungan Linux seperti proot Kali di Termux.
- Node.js **24 atau lebih baru** (menggunakan modul bawaan `node:sqlite`).
- npm.
- Git direkomendasikan untuk checkpoint status dan diff.
- FreeLLMAPI berjalan lokal di `http://127.0.0.1:3001`, dengan launcher tersedia di `~/freellmapi/cli/dist/index.js`.
- Claude Code tersedia melalui launcher FreeLLMAPI.
- Codex CLI terpasang dan sudah login dengan akun/langganan OpenAI jika ingin memakai failover Codex.

AI Orchestrator tidak menyediakan langganan atau API key agent. Biaya dan batas penggunaan tetap mengikuti layanan/provider yang kamu konfigurasi.

## Instalasi

Clone repository, lalu build dan pasang perintah global lokal:

```bash
git clone https://github.com/project-soe/ai-orchestrator.git
cd ai-orchestrator
npm ci
npm run build
npm link
```

Pastikan Node.js yang aktif adalah versi 24 atau lebih baru:

```bash
node --version
ai --version
```

Perintah `npm link` membuat perintah `ai` tersedia dari terminal. Untuk memperbarui instalasi setelah menarik perubahan:

```bash
cd ~/ai-orchestrator
git pull
npm ci
npm run build
```

## Konfigurasi FreeLLMAPI

Secara default, Claude Code dijalankan melalui launcher FreeLLMAPI pada:

```text
~/freellmapi/cli/dist/index.js
```

Gateway key unified disimpan terpisah dari repository pada:

```text
~/.config/ai-orchestrator/gateway.key
```

File tersebut harus berisi unified key FreeLLMAPI yang diawali `freellmapi-` dan memiliki permission **600**. Buat folder dan atur permission:

```bash
mkdir -p ~/.config/ai-orchestrator
chmod 700 ~/.config/ai-orchestrator
chmod 600 ~/.config/ai-orchestrator/gateway.key
```

Isi key dibuat/diperoleh dari instalasi FreeLLMAPI milikmu. Jangan menaruh key di repository, README, screenshot, issue, atau log publik. Jangan mengirim key ke orang lain.

Gateway menggunakan URL lokal `http://127.0.0.1:3001`. Pastikan service FreeLLMAPI aktif sebelum menjalankan tugas Claude.

### Codex CLI

Codex dijalankan dengan autentikasi Codex sendiri, bukan dengan API key FreeLLMAPI. Login Codex terlebih dahulu di lingkungan terminal yang sama. Orchestrator sengaja membatasi environment proses Codex agar kredensial gateway tidak ikut diwariskan.

## Cara menggunakan

### 1. Lihat bantuan

```bash
ai help
```

### 2. Periksa konfigurasi dan koneksi database

```bash
ai status
```

### 3. Lihat agent yang terdaftar

```bash
ai agents
```

Pada konfigurasi awal:
- Claude Code aktif sebagai agent utama dan menggunakan FreeLLMAPI.
- Codex aktif sebagai kandidat failover dengan autentikasi subscription sendiri.
- Gemini CLI dan OpenCode nonaktif dan belum didukung oleh runner produksi saat ini.

### 4. Lihat kebijakan

```bash
ai policy
```

### 5. Jalankan tugas pada folder saat ini

```bash
ai run "Periksa struktur proyek dan temukan bug yang paling penting"
```

### 6. Jalankan tugas pada workspace tertentu

```bash
ai run ~/web-sekolah "Audit alur autentikasi dan jalankan tes yang relevan"
ai run ~/freellmapi "Tinjau penanganan quota dan error provider"
```

Gunakan tanda kutip untuk instruksi yang terdiri dari beberapa kata. Agent dapat membaca dan mengubah file di workspace sesuai kemampuan dan izin agent yang dijalankan.

### 7. Lihat daftar tugas

```bash
ai tasks
```

## Kebijakan bawaan

File kebijakan berada di `config/policies.json`.

| Pengaturan | Nilai bawaan | Arti |
|---|---|---|
| `failoverMode` | `confirm` | Meminta persetujuan sebelum pindah agent |
| `routingPriority` | `api-first` | Prioritas jalur API/gateway |
| `recoveryMode` | `next-task` | Agent utama digunakan kembali pada tugas berikutnya |
| `maxAgentSwitchesPerTask` | `2` | Batas perpindahan agent per tugas |
| `checkpointBeforeSwitch` | `true` | Wajib menyimpan checkpoint sebelum failover |
| `singleWriterPerWorkspace` | `true` | Satu tugas produksi aktif per workspace |

File agent berada di `config/agents.json`. Ubah konfigurasi dengan hati-hati. Jangan aktifkan agent yang runner atau mode autentikasinya belum diimplementasikan.

## Data dan checkpoint

Database SQLite dibuat otomatis di:

```text
data/orchestrator.db
```

Database menyimpan:
- task, workspace, prompt, status, dan agent aktif;
- event mulai, gagal, checkpoint, dan failover;
- approval failover;
- checkpoint dalam format JSON.

Folder `data/` diabaikan Git dan tidak boleh diunggah ke repository. Buat backup database secara berkala jika riwayat tugas penting.

Lock workspace disimpan di:

```text
~/.config/ai-orchestrator/locks/
```

Jika proses mati mendadak, lock mungkin tertinggal. Periksa PID dan proses terkait sebelum menghapus lock secara manual. Lock tidak otomatis dicuri karena lebih aman menghentikan eksekusi ganda daripada mengambil alih workspace yang mungkin masih dipakai.

## Pengembangan dan pengujian

Pasang dependency:

```bash
npm ci
```

Perintah pemeriksaan:

```bash
npm run typecheck
npm run build
npm test
```

Tes menggunakan mock dan database sementara; tes tersebut tidak perlu memanggil model berbayar. GitHub Actions menjalankan pemeriksaan yang sama pada push dan pull request.

## Batasan yang perlu diketahui

- Saat ini runner produksi mengimplementasikan Claude Code melalui FreeLLMAPI dan Codex CLI melalui subscription sendiri.
- Gemini CLI dan OpenCode belum dapat dipakai hanya dengan mengaktifkan flag di file konfigurasi.
- Deteksi quota memakai pola pesan error. Provider yang mengubah format pesan dapat memerlukan pembaruan classifier.
- Failover bukan mekanisme pemulihan sempurna. Periksa checkpoint, diff, dan status Git sebelum melanjutkan pekerjaan penting.
- Orchestrator tidak melakukan rollback otomatis. Buat commit atau backup sebelum memberi agent tugas yang berisiko.
- Satu lock melindungi pemanggilan melalui CLI produksi pada satu host. Jangan menganggapnya sebagai distributed lock lintas mesin.
- Jalankan hanya pada repository/workspace yang kamu percayai dan tinjau perubahan agent sebelum commit atau deploy.

## Keamanan

- Jangan commit API key, OAuth token, file database, atau file konfigurasi rahasia.
- Simpan gateway key di luar repository dengan permission terbatas.
- Autentikasi Codex dipisahkan dari environment gateway.
- Periksa perubahan Git sebelum dan sesudah setiap tugas.
- Jangan jalankan agent pada direktori yang berisi data sensitif kecuali memang diperlukan dan kamu memahami kebijakan data provider.

## Lisensi

Belum ada lisensi open-source yang ditetapkan. Jangan menganggap kode ini boleh digunakan ulang atau didistribusikan dengan ketentuan tertentu sebelum file lisensi ditambahkan.
