import { Pool } from 'pg';
import crypto from 'crypto';
import PDFDocument from 'pdfkit';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error('DATABASE_URL is required for Netlify Functions.');
}

const sslRequired = /sslmode=require/i.test(databaseUrl) || databaseUrl.includes('neon.tech');
const pool = new Pool({
  connectionString: databaseUrl,
  ssl: sslRequired ? { rejectUnauthorized: false } : undefined,
});

let initPromise = null;

function inferOrigin(event) {
  if (process.env.APP_BASE_URL) return process.env.APP_BASE_URL.replace(/\/$/, '');

  const headers = event.headers || {};
  const host = headers['x-forwarded-host'] || headers.host;
  if (!host) return 'http://localhost:8888';

  const proto = headers['x-forwarded-proto'] || (host.includes('localhost') ? 'http' : 'https');
  return `${proto}://${host}`.replace(/\/$/, '');
}

function getRoutePath(event) {
  const rawUrl = event.rawUrl || event.url || '';
  let pathname = '/';

  try {
    pathname = new URL(rawUrl, 'http://localhost').pathname || '/';
  } catch {
    pathname = event.path || '/';
  }

  if (pathname.startsWith('/.netlify/functions/api')) {
    pathname = pathname.slice('/.netlify/functions/api'.length) || '/';
  }

  if (pathname.startsWith('/api')) {
    pathname = pathname.slice('/api'.length) || '/';
  }

  return pathname.startsWith('/') ? pathname : `/${pathname}`;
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

function mapVoucherRow(row, origin) {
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
    claimUrl: `${origin}/user.html?code=${encodeURIComponent(row.voucher_code)}`,
  };
}

async function initDatabase() {
  if (!initPromise) {
    initPromise = (async () => {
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
    })();
  }

  return initPromise;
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

function json(statusCode, payload, headers = {}) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
    body: JSON.stringify(payload),
  };
}

function text(statusCode, body, contentType, headers = {}) {
  return {
    statusCode,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      ...headers,
    },
    body,
  };
}

function csvEscape(value) {
  return `"${String(value ?? '').replace(/"/g, '""')}"`;
}

async function buildPdfBuffer(rows) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const doc = new PDFDocument({ size: 'A4', margin: 36 });

    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.fontSize(18).text('Voucher Report', { align: 'center' });
    doc.moveDown(0.5);
    doc.fontSize(10).text(`Generated: ${new Date().toLocaleString('id-ID')}`);
    doc.moveDown();

    rows.forEach((row, index) => {
      if (doc.y > 730) doc.addPage();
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
  });
}

async function handleGetHealth() {
  try {
    const result = await pool.query('SELECT NOW() AS now');
    return json(200, { ok: true, serverTime: result.rows[0].now });
  } catch (error) {
    console.error(error);
    return json(500, { ok: false, message: 'Database connection failed.' });
  }
}

async function handleGetVouchers(event, origin) {
  try {
    const query = event.queryStringParameters || {};
    const { search = '', status = 'all', limit = '500' } = query;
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
    return json(200, {
      ok: true,
      stats,
      vouchers: rows.map((row) => mapVoucherRow(row, origin)),
    });
  } catch (error) {
    console.error(error);
    return json(500, { ok: false, message: 'Failed to load vouchers.' });
  }
}

async function handleGenerate(event, origin) {
  const body = parseBody(event);
  const count = Math.min(500, Math.max(1, Number(body.count) || 1));
  const prefix = String(body.prefix || 'VCH');
  const title = String(body.title || 'Promo Voucher').trim() || 'Promo Voucher';
  const promoValue = toNumber(body.promoValue, 0);
  const expiresAt = body.expiresAt ? new Date(body.expiresAt) : null;

  if (expiresAt && Number.isNaN(expiresAt.getTime())) {
    return json(400, { ok: false, message: 'Tanggal kedaluwarsa tidak valid.' });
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
      created.push(mapVoucherRow(inserted, origin));
    }

    await client.query('COMMIT');
    return json(201, { ok: true, message: `${created.length} voucher berhasil dibuat.`, vouchers: created });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(error);
    return json(500, { ok: false, message: error.message || 'Gagal membuat voucher.' });
  } finally {
    client.release();
  }
}

async function handleGetVoucher(code, origin) {
  try {
    const normalizedCode = String(code || '').trim().toUpperCase();
    const { rows } = await pool.query('SELECT * FROM vouchers WHERE voucher_code = $1 LIMIT 1', [normalizedCode]);
    if (!rows[0]) {
      return json(404, { ok: false, message: 'Voucher tidak ditemukan.' });
    }

    const voucher = mapVoucherRow(rows[0], origin);
    const expired = voucher.expiresAt ? new Date(voucher.expiresAt).getTime() < Date.now() : false;
    return json(200, { ok: true, voucher, expired });
  } catch (error) {
    console.error(error);
    return json(500, { ok: false, message: 'Gagal mengambil data voucher.' });
  }
}

async function handleGetNextVoucher(code, origin) {
  try {
    const normalizedCode = String(code || '').trim().toUpperCase();
    const nextVoucher = await fetchNextAvailableVoucher(normalizedCode);
    if (!nextVoucher) {
      return json(200, { ok: true, voucher: null, message: 'Tidak ada voucher available berikutnya.' });
    }

    return json(200, { ok: true, voucher: mapVoucherRow(nextVoucher, origin) });
  } catch (error) {
    console.error(error);
    return json(500, { ok: false, message: 'Gagal mengambil voucher berikutnya.' });
  }
}

async function handleClaim(event, origin) {
  const body = parseBody(event);
  const code = String(body.code || '').trim().toUpperCase();
  const name = String(body.name || '').trim();
  const phone = String(body.phone || '').trim();
  const email = String(body.email || '').trim();

  if (!code) {
    return json(400, { ok: false, message: 'Kode voucher wajib diisi.' });
  }
  if (!name) {
    return json(400, { ok: false, message: 'Nama wajib diisi.' });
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
      return json(404, { ok: false, message: 'Voucher tidak ditemukan.' });
    }

    if (voucher.status === 'claimed') {
      await client.query('ROLLBACK');
      return json(409, { ok: false, message: 'Voucher sudah pernah diklaim.' });
    }

    if (voucher.expires_at && new Date(voucher.expires_at).getTime() < Date.now()) {
      await client.query('ROLLBACK');
      return json(410, { ok: false, message: 'Voucher sudah kedaluwarsa.' });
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

    return json(200, {
      ok: true,
      message: 'Voucher berhasil diklaim.',
      voucher: mapVoucherRow(updatedResult.rows[0], origin),
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(error);
    return json(500, { ok: false, message: 'Gagal melakukan claim voucher.' });
  } finally {
    client.release();
  }
}

async function handleExportCsv() {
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

    const csv = [headers, ...csvRows].map((line) => line.map(csvEscape).join(',')).join('\n');
    return text(200, `\uFEFF${csv}`, 'text/csv; charset=utf-8', {
      'Content-Disposition': 'attachment; filename="voucher-report.csv"',
    });
  } catch (error) {
    console.error(error);
    return json(500, { ok: false, message: 'Gagal export CSV.' });
  }
}

async function handleExportPdf() {
  try {
    const { rows } = await pool.query('SELECT * FROM vouchers ORDER BY created_at DESC');
    const pdfBuffer = await buildPdfBuffer(rows);
    return {
      statusCode: 200,
      isBase64Encoded: true,
      headers: {
        'Content-Type': 'application/pdf',
        'Cache-Control': 'no-store',
        'Content-Disposition': 'attachment; filename="voucher-report.pdf"',
      },
      body: pdfBuffer.toString('base64'),
    };
  } catch (error) {
    console.error(error);
    return json(500, { ok: false, message: 'Gagal export PDF.' });
  }
}

function parseBody(event) {
  if (!event.body) return {};
  if (event.isBase64Encoded) {
    return JSON.parse(Buffer.from(event.body, 'base64').toString('utf8'));
  }
  if (typeof event.body === 'string') {
    try {
      return JSON.parse(event.body);
    } catch {
      return {};
    }
  }
  return event.body || {};
}

export const handler = async (event) => {
  await initDatabase();
  const origin = inferOrigin(event);
  const routePath = getRoutePath(event);
  const method = String(event.httpMethod || 'GET').toUpperCase();

  if (routePath === '/health' && method === 'GET') return handleGetHealth();
  if (routePath === '/stream' && method === 'GET') {
    return json(501, {
      ok: false,
      message: 'Realtime streaming is not supported on Netlify Functions. Use polling fallback.',
    });
  }
  if (routePath === '/admin/vouchers' && method === 'GET') return handleGetVouchers(event, origin);
  if (routePath === '/admin/generate' && method === 'POST') return handleGenerate(event, origin);
  if (routePath.startsWith('/voucher/') && method === 'GET') {
    const voucherPath = routePath.replace('/voucher/', '');
    if (voucherPath.endsWith('/next')) {
      return handleGetNextVoucher(voucherPath.replace(/\/next$/, ''), origin);
    }
    return handleGetVoucher(voucherPath, origin);
  }
  if (routePath === '/claim' && method === 'POST') return handleClaim(event, origin);
  if (routePath === '/admin/export.csv' && method === 'GET') return handleExportCsv();
  if (routePath === '/admin/export.pdf' && method === 'GET') return handleExportPdf();

  return json(404, { ok: false, message: 'Not found.' });
};
