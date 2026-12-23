// server.js
require('dotenv').config();

const express = require('express');
const session = require('express-session');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const db = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

// Painel sem uso por este tempo (em minutos) volta para a tela de login.
const ADMIN_IDLE_MINUTES = Number(process.env.ADMIN_IDLE_MINUTES) > 0
  ? Number(process.env.ADMIN_IDLE_MINUTES)
  : 10;

// Sem SESSION_SECRET no .env, usa um segredo aleatório a cada inicialização.
// Nunca um valor fixo no código: quem o conhecesse poderia forjar o cookie de sessão.
if (!process.env.SESSION_SECRET) {
  console.warn('SESSION_SECRET não definido no .env: o login do painel será perdido ao reiniciar o servidor.');
}

// Onde as imagens enviadas ficam salvas. Por padrão, a pasta "uploads" do projeto,
// mas dá para apontar para outro lugar com UPLOADS_DIR no .env.
const UPLOADS_DIR = process.env.UPLOADS_DIR
  ? path.resolve(process.env.UPLOADS_DIR)
  : path.join(__dirname, 'uploads');

if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// Em hospedagens com proxy na frente, isso faz o Express
// enxergar corretamente que a conexão é HTTPS.
app.set('trust proxy', 1);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(session({
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: false,
  saveUninitialized: false,
  rolling: true, // cada acesso renova o prazo da sessão
  cookie: {
    // Quem controla a inatividade na tela é o admin.js; aqui o servidor garante
    // o mesmo limite, com 1 minuto de folga por causa do intervalo entre os avisos do painel.
    maxAge: (ADMIN_IDLE_MINUTES + 1) * 60 * 1000,
    httpOnly: true,
    sameSite: 'lax',
    secure: 'auto' // cookie "seguro" só quando o acesso é por HTTPS
  }
}));

// Endereço curto do painel
app.get(['/painel_admin', '/admin'], (req, res) => res.redirect('/admin/admin.html'));

app.use('/uploads', express.static(UPLOADS_DIR));
app.use(express.static(path.join(__dirname, 'public')));

// Express 4 não captura erros de funções async sozinho; este helper faz isso.
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Data de "hoje" no fuso de Brasília (evita o show do dia sumir à noite por causa do UTC)
function todayBR() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}

// Garante que o valor recebido é texto. Um objeto ou lista no lugar do texto
// alteraria a consulta SQL montada pelo mysql2.
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

const CATEGORIES = ['espaco', 'quadra', 'prato', 'bebida'];

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

// ---------------------------------------------------------------
// Upload de imagens
// ---------------------------------------------------------------
const IMAGE_EXTENSIONS = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif'
};

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    // A extensão vem do tipo aceito, não do nome enviado (evita salvar um .html, por exemplo)
    cb(null, `${crypto.randomUUID()}${IMAGE_EXTENSIONS[file.mimetype]}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    const ok = Object.hasOwn(IMAGE_EXTENSIONS, file.mimetype);
    cb(ok ? null : new Error('Formato de imagem não suportado'), ok);
  }
});

function deleteUploadedFile(imagePath) {
  if (!imagePath) return;
  const filePath = path.join(UPLOADS_DIR, path.basename(imagePath));
  fs.unlink(filePath, () => {}); // ignora erro se o arquivo já não existir
}

// Recebe a imagem do formulário e, se o pedido falhar, descarta o arquivo já salvo
function uploadImage(req, res, next) {
  res.on('finish', () => {
    if (res.statusCode >= 400 && req.file) deleteUploadedFile(req.file.filename);
  });
  upload.single('image')(req, res, next);
}

// ---------------------------------------------------------------
// Autenticação do admin
// ---------------------------------------------------------------
function requireAdmin(req, res, next) {
  if (req.session && req.session.isAdmin) return next();
  return res.status(401).json({ error: 'Não autenticado' });
}

// Limite de tentativas de senha, contado por endereço IP
const LOGIN_MAX_ATTEMPTS = 10;
const LOGIN_LOCK_MS = 30 * 1000;
const LOGIN_FORGET_MS = 15 * 60 * 1000; // sem novas tentativas, a contagem zera
const loginAttempts = new Map(); // ip -> { count, lockedUntil, last }

setInterval(() => {
  for (const [ip, a] of loginAttempts) {
    if (Date.now() - a.last > LOGIN_FORGET_MS) loginAttempts.delete(ip);
  }
}, 60 * 1000).unref();

function sendLocked(res, attempt) {
  const retryAfter = Math.ceil((attempt.lockedUntil - Date.now()) / 1000);
  res.set('Retry-After', String(retryAfter));
  res.status(429).json({
    error: `Muitas tentativas. Aguarde ${retryAfter} segundos para tentar de novo.`,
    retryAfter
  });
}

app.post('/api/admin/login', asyncHandler(async (req, res) => {
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const hash = process.env.ADMIN_PASSWORD_HASH;

  if (!hash) {
    return res.status(500).json({ error: 'Senha do admin não configurada no servidor (.env)' });
  }

  let attempt = loginAttempts.get(req.ip);
  if (attempt && attempt.lockedUntil > Date.now()) return sendLocked(res, attempt);

  const expired = attempt && (attempt.lockedUntil || Date.now() - attempt.last > LOGIN_FORGET_MS);
  if (!attempt || expired) {
    attempt = { count: 0, lockedUntil: 0, last: 0 };
    loginAttempts.set(req.ip, attempt);
  }

  // Conta antes de conferir a senha: várias tentativas simultâneas não furam o limite
  attempt.count += 1;
  attempt.last = Date.now();
  if (attempt.count >= LOGIN_MAX_ATTEMPTS) attempt.lockedUntil = Date.now() + LOGIN_LOCK_MS;

  if (!password || !(await bcrypt.compare(password, hash))) {
    if (attempt.lockedUntil) return sendLocked(res, attempt);
    const left = LOGIN_MAX_ATTEMPTS - attempt.count;
    return res.status(401).json({
      error: left > 3
        ? 'Senha incorreta.'
        : `Senha incorreta. ${left === 1 ? 'Resta 1 tentativa' : `Restam ${left} tentativas`}.`
    });
  }

  loginAttempts.delete(req.ip);

  // Nova sessão a cada login
  await new Promise((resolve, reject) => {
    req.session.regenerate((err) => (err ? reject(err) : resolve()));
  });
  req.session.isAdmin = true;
  res.json({ ok: true, idleMinutes: ADMIN_IDLE_MINUTES });
}));

app.post('/api/admin/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('connect.sid');
    res.json({ ok: true });
  });
});

// Também é chamada pelo painel, enquanto há uso, para renovar a sessão
app.get('/api/admin/session', (req, res) => {
  res.json({
    isAdmin: !!(req.session && req.session.isAdmin),
    idleMinutes: ADMIN_IDLE_MINUTES
  });
});

// ---------------------------------------------------------------
// Shows (público: listar / admin: criar, editar, excluir)
// ---------------------------------------------------------------
app.get('/api/shows', asyncHandler(async (req, res) => {
  const shows = await db.getShows();
  const today = todayBR();

  const upcoming = shows
    .filter((s) => s.date >= today)
    .sort((a, b) => a.date.localeCompare(b.date));

  const past = shows
    .filter((s) => s.date < today)
    .sort((a, b) => b.date.localeCompare(a.date));

  res.json({ upcoming, past });
}));

app.post('/api/admin/shows', requireAdmin, uploadImage, asyncHandler(async (req, res) => {
  const title = text(req.body.title);
  const artist = text(req.body.artist);
  const date = text(req.body.date);
  if (!title || !artist || !isValidDate(date)) {
    return res.status(400).json({ error: 'Preencha nome do evento, artista e uma data válida.' });
  }

  const show = await db.createShow({
    id: crypto.randomUUID(),
    title,
    artist,
    date,
    image: req.file ? `/uploads/${req.file.filename}` : null
  });

  res.status(201).json(show);
}));

app.put('/api/admin/shows/:id', requireAdmin, uploadImage, asyncHandler(async (req, res) => {
  const show = await db.getShowById(req.params.id);
  if (!show) return res.status(404).json({ error: 'Show não encontrado.' });

  const title = text(req.body.title);
  const artist = text(req.body.artist);
  const date = text(req.body.date);
  if (date && !isValidDate(date)) {
    return res.status(400).json({ error: 'Informe uma data válida.' });
  }
  if (title) show.title = title;
  if (artist) show.artist = artist;
  if (date) show.date = date;

  const oldImage = show.image;
  if (req.file) show.image = `/uploads/${req.file.filename}`;

  const updated = await db.updateShow(show);
  if (req.file) deleteUploadedFile(oldImage); // só apaga a antiga depois de salvar
  res.json(updated);
}));

app.delete('/api/admin/shows/:id', requireAdmin, asyncHandler(async (req, res) => {
  const show = await db.getShowById(req.params.id);
  if (!show) return res.status(404).json({ error: 'Show não encontrado.' });

  await db.deleteShow(show.id);
  deleteUploadedFile(show.image);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------
// Itens: pratos, bebidas e fotos do espaço
// (público: listar / admin: criar, editar, excluir)
// ---------------------------------------------------------------
app.get('/api/items', asyncHandler(async (req, res) => {
  const { category } = req.query;
  if (category !== undefined && !CATEGORIES.includes(category)) {
    return res.status(400).json({ error: 'Categoria inválida.' });
  }
  res.json(await db.getItems(category));
}));

app.post('/api/admin/items', requireAdmin, uploadImage, asyncHandler(async (req, res) => {
  const { category } = req.body;
  const name = text(req.body.name);
  if (!CATEGORIES.includes(category) || !name) {
    return res.status(400).json({ error: 'Preencha categoria e nome.' });
  }

  const item = await db.createItem({
    id: crypto.randomUUID(),
    category,
    name,
    description: text(req.body.description),
    price: text(req.body.price),
    image: req.file ? `/uploads/${req.file.filename}` : null
  });

  res.status(201).json(item);
}));

app.put('/api/admin/items/:id', requireAdmin, uploadImage, asyncHandler(async (req, res) => {
  const item = await db.getItemById(req.params.id);
  if (!item) return res.status(404).json({ error: 'Item não encontrado.' });

  const { name, description, price, category } = req.body;
  if (category !== undefined && !CATEGORIES.includes(category)) {
    return res.status(400).json({ error: 'Categoria inválida.' });
  }
  if (text(name)) item.name = text(name);
  if (description !== undefined) item.description = text(description);
  if (price !== undefined) item.price = text(price);
  if (category) item.category = category;

  const oldImage = item.image;
  if (req.file) item.image = `/uploads/${req.file.filename}`;

  const updated = await db.updateItem(item);
  if (req.file) deleteUploadedFile(oldImage); // só apaga a antiga depois de salvar
  res.json(updated);
}));

app.delete('/api/admin/items/:id', requireAdmin, asyncHandler(async (req, res) => {
  const item = await db.getItemById(req.params.id);
  if (!item) return res.status(404).json({ error: 'Item não encontrado.' });

  await db.deleteItem(item.id);
  deleteUploadedFile(item.image);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------
// Quadra (Esportes e Lazer): dimensões e esportes praticados.
// As fotos da quadra usam as rotas de itens, com category = 'quadra'.
// ---------------------------------------------------------------
const COURT_LIMITS = { length: [6, 30], width: [4, 16] }; // mesmos limites do desenho na tela

app.get('/api/court', asyncHandler(async (req, res) => {
  res.json(await db.getCourt());
}));

app.put('/api/admin/court', requireAdmin, asyncHandler(async (req, res) => {
  const length = Number(req.body.length);
  const width = Number(req.body.width);
  const [lMin, lMax] = COURT_LIMITS.length;
  const [wMin, wMax] = COURT_LIMITS.width;

  if (Number.isNaN(length) || Number.isNaN(width)
      || length < lMin || length > lMax || width < wMin || width > wMax) {
    return res.status(400).json({
      error: `Use comprimento entre ${lMin} e ${lMax} m e largura entre ${wMin} e ${wMax} m.`
    });
  }

  res.json(await db.saveCourt({ length, width }));
}));

app.get('/api/sports', asyncHandler(async (req, res) => {
  res.json(await db.getSports());
}));

app.post('/api/admin/sports', requireAdmin, asyncHandler(async (req, res) => {
  const { emoji, name, description } = req.body;
  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: 'Informe o nome do esporte.' });
  }

  const sport = await db.createSport({
    id: crypto.randomUUID(),
    emoji: String(emoji || '🏖️').trim().slice(0, 8),
    name: String(name).trim(),
    description: String(description || '').trim()
  });
  res.status(201).json(sport);
}));

app.delete('/api/admin/sports/:id', requireAdmin, asyncHandler(async (req, res) => {
  const removed = await db.deleteSport(req.params.id);
  if (!removed) return res.status(404).json({ error: 'Esporte não encontrado.' });
  res.json({ ok: true });
}));

// ---------------------------------------------------------------
// Localização
// ---------------------------------------------------------------
app.get('/api/location', asyncHandler(async (req, res) => {
  res.json(await db.getLocation());
}));

app.put('/api/admin/location', requireAdmin, asyncHandler(async (req, res) => {
  const address = text(req.body.address);
  // String(...) || NaN: campo vazio é inválido (Number('') viraria 0)
  const latNum = Number(String(req.body.lat ?? '').trim() || NaN);
  const lngNum = Number(String(req.body.lng ?? '').trim() || NaN);

  if (!address || !(Math.abs(latNum) <= 90) || !(Math.abs(lngNum) <= 180)) {
    return res.status(400).json({ error: 'Preencha endereço e coordenadas válidas.' });
  }

  res.json(await db.saveLocation({
    address,
    lat: latNum,
    lng: lngNum,
    description: text(req.body.description)
  }));
}));

// Rota de API que não existe responde em JSON, como as demais
app.use('/api', (req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));

// ---------------------------------------------------------------
// Tratamento de erros (deve ficar depois de todas as rotas)
// ---------------------------------------------------------------
app.use((err, req, res, next) => {
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({ error: 'A imagem deve ter no máximo 5 MB.' });
  }
  if (err.code === 'ER_DATA_TOO_LONG') {
    return res.status(400).json({ error: 'Um dos textos é longo demais. Reduza e tente de novo.' });
  }
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Dados enviados em formato inválido.' });
  }
  if (err instanceof multer.MulterError || err.message === 'Formato de imagem não suportado') {
    return res.status(400).json({ error: err.message });
  }
  console.error(err);
  res.status(500).json({ error: 'Erro interno do servidor.' });
});

// ---------------------------------------------------------------
// Inicialização: conecta no MySQL, cria tabelas se preciso e sobe o servidor
// ---------------------------------------------------------------
db.initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Sport Beach rodando em http://localhost:${PORT}`);
      console.log(`Painel do admin em http://localhost:${PORT}/painel_admin`);
    });
  })
  .catch((err) => {
    console.error('Não foi possível conectar ao MySQL. Confira as variáveis DB_* no .env.');
    console.error(err.message);
    process.exit(1);
  });
