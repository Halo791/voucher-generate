import express from 'express';
import { Pool } from 'pg';
import crypto from 'crypto';
import PDFDocument from 'pdfkit';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, '..', 'public');
const envPath = path.join(__dirname, '..', '.env');

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;

  const contents = fs.readFileSync(filePath, 'utf8');
  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const equalsIndex = trimmed.indexOf('=');
    if (equalsIndex === -1) continue;

    const key = trimmed.slice(0, equalsIndex).trim();
    if (!key || process.env[key] !== undefined) continue;

    let value = trimmed.slice(equalsIndex + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }

    process.env[key] = value;
  }
}

loadEnvFile(envPath);

const app = express();
const port = Number(process.env.PORT || 3000);
const databaseUrl = process.env.DATABASE_URL;
const appBaseUrl = process.env.APP_BASE_URL || `http://localhost:${port}`;

if (!databaseUrl) {
  console.error('DATABASE_URL is required. Add it to your environment before starting the server.');
  process.exit(1);
}

const sslRequired = /sslmode=require/i.test(databaseUrl) || databaseUrl.includes('neon.tech');
const pool = new Pool({
  connectionString: databaseUrl,
  ssl: sslRequired ? { rejectUnauthorized: false } : undefined,
});

const sseClients = new Set();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(publicDir));

function sendEvent(type, payload) {
  const message = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    client.write(message);
  }
}

function generateVoucherCode(prefix = 'VCH') {
  const cleanPrefix = (prefix || 'VCH').replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 12) || 'VCH';
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const randomPart = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `${cleanPrefix}-${datePart}-${randomPart}`;
}

function toNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function buildVoucherClaimUrl(code) {
  return `${appBaseUrl.replace(/\/$/, '')}/user.html?code=${encodeURIComponent(code)}`;
}

async function initDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS vouchers (
      id BIGSERIAL PRIMARY KEY,
      voucher_code VARCHAR(64) NOT NULL UNIQUE,
      title TEXT NOT NULL DEFAULT 'Promo Voucher',
      promo_value NUMERIC(12,2) NOT NULL DEFAULT 0,
      status VARCHAR(16) NOT NULL DEFAULT 'available',
      expires_at TIMESTAMPTZ NULL,
      claimed_by_name TEXT NULL,
      claimed_by_phone TEXT NULL,
      claimed_by_email TEXT NULL,
      claimed_at TIMESTAMPTZ NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      meta JSONB NOT NULL DEFAULT '{}'::jsonb,
      CONSTRAINT vouchers_status_check CHECK (status IN ('available', 'claimed'))
    );
  `);

  await pool.query(`CREATE INDEX IF NOT EXISTS idx_vouchers_status ON vouchers(status);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_vouchers_created_at ON vouchers(created_at DESC);`);
}

function mapVoucherRow(row) {
  return {
    id: row.id,
    code: row.voucher_code,
    title: row.title,
    promoValue: Number(row.promo_value),
    status: row.status,
    expiresAt: row.expires_at,
    claimedByName: row.claimed_by_name,
    claimedByPhone: row.claimed_by_phone,
    claimedByEmail: row.claimed_by_email,
    claimedAt: row.claimed_at,
    createdAt: row.created_at,
    meta: row.meta || {},
    claimUrl: buildVoucherClaimUrl(row.voucher_code),
  };
}

async function fetchStats() {
  const { rows } = await pool.query(`
    SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE status = 'available')::int AS available,
      COUNT(*) FILTER (WHERE status = 'claimed')::int AS claimed
    FROM vouchers;
  `);
  return rows[0] || { total: 0, available: 0, claimed: 0 };
}

async function fetchNextAvailableVoucher(code) {
  const { rows: currentRows } = await pool.query(
    'SELECT created_at FROM vouchers WHERE voucher_code = $1 LIMIT 1',
    [code],
  );

  const currentCreatedAt = currentRows[0]?.created_at || null;
  if (!currentCreatedAt) {
    const { rows } = await pool.query(
      `SELECT * FROM vouchers
       WHERE status = 'available'
       ORDER BY created_at ASC
       LIMIT 1`,
    );
    return rows[0] || null;
  }

  const { rows } = await pool.query(
    `SELECT * FROM vouchers
     WHERE status = 'available'
       AND created_at > $1
     ORDER BY created_at ASC
     LIMIT 1`,
    [currentCreatedAt],
  );

  if (rows[0]) return rows[0];

  const fallback = await pool.query(
    `SELECT * FROM vouchers
     WHERE status = 'available'
     ORDER BY created_at ASC
     LIMIT 1`,
  );
  return fallback.rows[0] || null;
}

app.get('/api/health', async (_req, res) => {
  try {
    const result = await pool.query('SELECT NOW() AS now');
    res.json({ ok: true, serverTime: result.rows[0].now });
  } catch (error) {
    console.error(error);
    res.status(500).json({ ok: false, message: 'Database connection failed.' });
  }
});

app.get('/api/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
  sseClients.add(res);

  req.on('close', () => {
    sseClients.delete(res);
  });
});

app.get('/api/admin/vouchers', async (req, res) => {
  try {
    const { search = '', status = 'all', limit = '500' } = req.query;
    const params = [];
    const conditions = [];

    if (status !== 'all') {
      params.push(status);
      conditions.push(`status = $${params.length}`);
    }

    if (search) {
      params.push(`%${search}%`);
      conditions.push(`(
        voucher_code ILIKE $${params.length}
        OR COALESCE(title, '') ILIKE $${params.length}
        OR COALESCE(claimed_by_name, '') ILIKE $${params.length}
        OR COALESCE(claimed_by_phone, '') ILIKE $${params.length}
        OR COALESCE(claimed_by_email, '') ILIKE $${params.length}
      )`);
    }

    const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 500));
    params.push(safeLimit);

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const { rows } = await pool.query(
      `SELECT * FROM vouchers ${whereClause} ORDER BY created_at DESC LIMIT $${params.length}`,
      params,
    );

    const stats = await fetchStats();
    res.json({ ok: true, stats, vouchers: rows.map(mapVoucherRow) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ ok: false, message: 'Failed to load vouchers.' });
  }
});

app.post('/api/admin/generate', async (req, res) => {
  const count = Math.min(500, Math.max(1, Number(req.body.count) || 1));
  const prefix = String(req.body.prefix || 'VCH');
  const title = String(req.body.title || 'Promo Voucher').trim() || 'Promo Voucher';
  const promoValue = toNumber(req.body.promoValue, 0);
  const expiresAt = req.body.expiresAt ? new Date(req.body.expiresAt) : null;

  if (expiresAt && Number.isNaN(expiresAt.getTime())) {
    return res.status(400).json({ ok: false, message: 'Tanggal kedaluwarsa tidak valid.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const created = [];

    for (let i = 0; i < count; i += 1) {
      let inserted = null;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const code = generateVoucherCode(prefix);
        const result = await client.query(
          `INSERT INTO vouchers (voucher_code, title, promo_value, expires_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (voucher_code) DO NOTHING
           RETURNING *`,
          [code, title, promoValue, expiresAt ? expiresAt.toISOString() : null],
        );
        if (result.rows[0]) {
          inserted = result.rows[0];
          break;
        }
      }
      if (!inserted) {
        throw new Error('Gagal membuat kode voucher unik setelah beberapa percobaan.');
      }
      created.push(mapVoucherRow(inserted));
    }

    await client.query('COMMIT');

    sendEvent('vouchers-updated', { reason: 'generated', count: created.length });
    res.status(201).json({ ok: true, message: `${created.length} voucher berhasil dibuat.`, vouchers: created });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(error);
    res.status(500).json({ ok: false, message: error.message || 'Gagal membuat voucher.' });
  } finally {
    client.release();
  }
});

app.get('/api/voucher/:code', async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const { rows } = await pool.query('SELECT * FROM vouchers WHERE voucher_code = $1 LIMIT 1', [code]);
    if (!rows[0]) {
      return res.status(404).json({ ok: false, message: 'Voucher tidak ditemukan.' });
    }

    const voucher = mapVoucherRow(rows[0]);
    const expired = voucher.expiresAt ? new Date(voucher.expiresAt).getTime() < Date.now() : false;
    res.json({ ok: true, voucher, expired });
  } catch (error) {
    console.error(error);
    res.status(500).json({ ok: false, message: 'Gagal mengambil data voucher.' });
  }
});

app.get('/api/voucher/:code/next', async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const nextVoucher = await fetchNextAvailableVoucher(code);
    if (!nextVoucher) {
      return res.json({ ok: true, voucher: null, message: 'Tidak ada voucher available berikutnya.' });
    }

    res.json({ ok: true, voucher: mapVoucherRow(nextVoucher) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ ok: false, message: 'Gagal mengambil voucher berikutnya.' });
  }
});

app.post('/api/claim', async (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase();
  const name = String(req.body.name || '').trim();
  const phone = String(req.body.phone || '').trim();
  const email = String(req.body.email || '').trim();

  if (!code) {
    return res.status(400).json({ ok: false, message: 'Kode voucher wajib diisi.' });
  }
  if (!name) {
    return res.status(400).json({ ok: false, message: 'Nama wajib diisi.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const voucherResult = await client.query(
      'SELECT * FROM vouchers WHERE voucher_code = $1 FOR UPDATE',
      [code],
    );

    const voucher = voucherResult.rows[0];
    if (!voucher) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, message: 'Voucher tidak ditemukan.' });
    }

    if (voucher.status === 'claimed') {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, message: 'Voucher sudah pernah diklaim.' });
    }

    if (voucher.expires_at && new Date(voucher.expires_at).getTime() < Date.now()) {
      await client.query('ROLLBACK');
      return res.status(410).json({ ok: false, message: 'Voucher sudah kedaluwarsa.' });
    }

    const updatedResult = await client.query(
      `UPDATE vouchers
       SET status = 'claimed',
           claimed_by_name = $2,
           claimed_by_phone = $3,
           claimed_by_email = $4,
           claimed_at = NOW()
       WHERE voucher_code = $1
       RETURNING *`,
      [code, name, phone || null, email || null],
    );

    await client.query('COMMIT');

    const updatedVoucher = mapVoucherRow(updatedResult.rows[0]);
    sendEvent('vouchers-updated', { reason: 'claimed', code: updatedVoucher.code });

    res.json({
      ok: true,
      message: 'Voucher berhasil diklaim.',
      voucher: updatedVoucher,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(error);
    res.status(500).json({ ok: false, message: 'Gagal melakukan claim voucher.' });
  } finally {
    client.release();
  }
});

app.get('/api/admin/export.csv', async (_req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM vouchers ORDER BY created_at DESC');
    const headers = [
      'Kode Voucher',
      'Judul',
      'Nilai Promo',
      'Status',
      'Expired At',
      'Nama Claim',
      'Telepon',
      'Email',
      'Claimed At',
      'Created At',
    ];
    const csvRows = rows.map((row) => [
      row.voucher_code,
      row.title,
      row.promo_value,
      row.status,
      row.expires_at || '',
      row.claimed_by_name || '',
      row.claimed_by_phone || '',
      row.claimed_by_email || '',
      row.claimed_at || '',
      row.created_at || '',
    ]);

    const escapeCell = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
    const csv = [headers, ...csvRows].map((line) => line.map(escapeCell).join(',')).join('\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="voucher-report.csv"');
    res.send(`\uFEFF${csv}`);
  } catch (error) {
    console.error(error);
    res.status(500).json({ ok: false, message: 'Gagal export CSV.' });
  }
});

app.get('/api/admin/export.pdf', async (_req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM vouchers ORDER BY created_at DESC');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="voucher-report.pdf"');

    const doc = new PDFDocument({ size: 'A4', margin: 36 });
    doc.pipe(res);

    doc.fontSize(18).text('Voucher Report', { align: 'center' });
    doc.moveDown(0.5);
    doc.fontSize(10).text(`Generated: ${new Date().toLocaleString('id-ID')}`);
    doc.moveDown();

    rows.forEach((row, index) => {
      if (doc.y > 730) {
        doc.addPage();
      }
      doc.fontSize(11).text(`${index + 1}. ${row.voucher_code} • ${row.status.toUpperCase()}`);
      doc.fontSize(9)
        .text(`Judul: ${row.title}`)
        .text(`Nilai promo: Rp ${Number(row.promo_value).toLocaleString('id-ID')}`)
        .text(`Expired: ${row.expires_at ? new Date(row.expires_at).toLocaleString('id-ID') : '-'}`)
        .text(`Claim by: ${row.claimed_by_name || '-'} | ${row.claimed_by_phone || '-'} | ${row.claimed_by_email || '-'}`)
        .text(`Claimed at: ${row.claimed_at ? new Date(row.claimed_at).toLocaleString('id-ID') : '-'}`)
        .text(`Created at: ${row.created_at ? new Date(row.created_at).toLocaleString('id-ID') : '-'}`);
      doc.moveDown();
    });

    doc.end();
  } catch (error) {
    console.error(error);
    res.status(500).json({ ok: false, message: 'Gagal export PDF.' });
  }
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ ok: false, message: 'Unexpected server error.' });
});

async function start() {
  await initDatabase();
  app.listen(port, () => {
    console.log(`Voucher app running on ${appBaseUrl}`);
  });
}

start().catch((error) => {
  console.error('Failed to start application:', error);
  process.exit(1);
});
