import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { exec } from 'child_process';
import { fileURLToPath } from 'url';
import multer from 'multer';
import convert from 'heic-convert';
import { db } from './db.js';
import { isR2Configured, uploadFileToR2 } from './r2.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.join(__dirname, '..');

const app = express();
const PORT = process.env.PORT || 4000;

// Configurar carpetas de subidas
const uploadsDir = path.join(rootDir, 'uploads');
const videosDir = path.join(uploadsDir, 'videos');
const thumbsDir = path.join(uploadsDir, 'thumbnails');
const FFMPEG_BIN = process.env.FFMPEG_PATH || (process.platform === 'win32' ? 'C:\\Users\\Admin\\Desktop\\Tahoma2D\\ffmpeg\\ffmpeg.exe' : 'ffmpeg');

// Optimizador automático de video comercial (H.264 + FastStart moov atom al inicio)
function optimizeVideoAsync(rawFilePath) {
  if (!rawFilePath || !fs.existsSync(rawFilePath)) return;
  const isWin = process.platform === 'win32';
  const hasCustomBin = isWin && fs.existsSync(FFMPEG_BIN);
  const ffmpegCmd = hasCustomBin ? `"${FFMPEG_BIN}"` : 'ffmpeg';
  const tempPath = rawFilePath + '.opt.mp4';
  const codec = isWin ? 'h264_mf' : 'libx264';
  const cmd = `${ffmpegCmd} -i "${rawFilePath}" -c:v ${codec} -preset fast -b:v 2500k -c:a aac -b:a 128k -movflags +faststart "${tempPath}" -y`;
  
  exec(cmd, (err) => {
    if (!err && fs.existsSync(tempPath)) {
      try {
        fs.copyFileSync(tempPath, rawFilePath);
        fs.unlinkSync(tempPath);
        console.log(`✅ Video optimizado con éxito (FastStart): ${path.basename(rawFilePath)}`);
      } catch (e) {
        console.error('Error reemplazando video optimizado:', e);
      }
    } else {
      const cmdFast = `${ffmpegCmd} -i "${rawFilePath}" -c copy -movflags +faststart "${tempPath}" -y`;
      exec(cmdFast, (err2) => {
        if (!err2 && fs.existsSync(tempPath)) {
          try {
            fs.copyFileSync(tempPath, rawFilePath);
            fs.unlinkSync(tempPath);
            console.log(`✅ Video optimizado con FastStart copy: ${path.basename(rawFilePath)}`);
          } catch (e) {}
        }
      });
    }
  });
}



// Convertidor automático de fotos HEIC/HEIF (iPhones y Android modernos) a JPEG estándar compatible
async function ensureJpegCompatible(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return filePath;
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.heic' || ext === '.heif') {
    try {
      const inputBuffer = fs.readFileSync(filePath);
      const outputBuffer = await convert({
        buffer: inputBuffer,
        format: 'JPEG',
        quality: 0.88
      });
      const jpgPath = filePath.replace(/\.(heic|heif)$/i, '.jpg');
      fs.writeFileSync(jpgPath, outputBuffer);
      try { fs.unlinkSync(filePath); } catch (e) {}
      console.log(`📸 Imagen convertida con éxito a JPEG: ${path.basename(filePath)} -> ${path.basename(jpgPath)}`);
      return jpgPath;
    } catch (err) {
      console.error('⚠️ Error convirtiendo HEIC a JPEG:', err);
      return filePath;
    }
  }
  return filePath;
}

// Helper: Convertir archivo de imagen a Base64 Data URI permanente si <= 850KB para persistencia total en PostgreSQL Cloud
function fileToDataUriIfReasonable(filePath, maxBytes = 850 * 1024) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (stat.size <= maxBytes) {
      const buf = fs.readFileSync(filePath);
      const ext = path.extname(filePath).toLowerCase().replace('.', '') || 'jpeg';
      const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
      return `data:${mime};base64,${buf.toString('base64')}`;
    }
  } catch (err) {
    console.error('⚠️ Error convirtiendo archivo a Data URI:', err.message);
  }
  return null;
}

// Helper unificado: convierte HEIC, sube a Cloudflare R2 si está configurado, o usa respaldo DataURI/local
async function persistUploadedImage(rawFilePath) {
  const finalPath = await ensureJpegCompatible(rawFilePath);
  const r2Url = await uploadFileToR2(finalPath, 'photos');
  if (r2Url) {
    try { fs.unlinkSync(finalPath); } catch (e) {}
    return r2Url;
  }
  const dataUri = fileToDataUriIfReasonable(finalPath);
  return dataUri || `/uploads/thumbnails/${path.basename(finalPath)}`;
}

// Helper unificado: sube video a Cloudflare R2 si está configurado, o usa stream local
async function persistUploadedVideo(videoFile) {
  if (!videoFile) return null;
  if (isR2Configured()) {
    const r2Url = await uploadFileToR2(videoFile.path, 'videos', videoFile.mimetype);
    if (r2Url) {
      try { fs.unlinkSync(videoFile.path); } catch (e) {}
      return r2Url;
    }
  }
  return `/api/stream/${videoFile.filename}`;
}

[uploadsDir, videosDir, thumbsDir].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// Middleware
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Archivos estáticos con prevención estricta de caché para móviles
app.use((req, res, next) => {
  if (req.url.endsWith('.js') || req.url.endsWith('.css') || req.url === '/' || req.url.endsWith('.html')) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
});

// Endpoint dedicado para servir la miniatura de producto en formato binario JPEG/PNG
// Compatible 100% con crawlers de WhatsApp, Facebook, Twitter y Telegram
app.get('/api/videos/:id/thumbnail.jpg', (req, res) => {
  try {
    const video = db.getVideoById(req.params.id);
    if (!video) {
      return res.sendFile(path.join(rootDir, 'public', 'icons', 'app-icon-commerce.jpg'));
    }

    const img = (Array.isArray(video.photos) && video.photos[0]) || 
                (Array.isArray(video.detailPhotos) && video.detailPhotos[0]) || 
                video.thumbnailUrl || '';

    if (!img) {
      return res.sendFile(path.join(rootDir, 'public', 'icons', 'app-icon-commerce.jpg'));
    }

    // 1. Imagen Base64 Data URI
    if (img.startsWith('data:image/')) {
      const commaIdx = img.indexOf(',');
      if (commaIdx !== -1) {
        const header = img.substring(0, commaIdx);
        const mimeMatch = header.match(/^data:([^;]+);base64/);
        const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';
        const base64Data = img.substring(commaIdx + 1);
        const buffer = Buffer.from(base64Data, 'base64');
        res.setHeader('Content-Type', mimeType);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.send(buffer);
      }
    }

    // 2. URL externa (http / https)
    if (img.startsWith('http://') || img.startsWith('https://')) {
      return res.redirect(302, img);
    }

    // 3. Archivo local relativo (/uploads/...)
    const cleanPath = img.replace(/^\/+/, '');
    const localFile = path.join(rootDir, cleanPath);
    if (fs.existsSync(localFile)) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.sendFile(localFile);
    }

    return res.sendFile(path.join(rootDir, 'public', 'icons', 'app-icon-commerce.jpg'));
  } catch (err) {
    console.error('Error sirviendo thumbnail.jpg:', err);
    return res.sendFile(path.join(rootDir, 'public', 'icons', 'app-icon-commerce.jpg'));
  }
});

// Endpoint dedicado para servir el avatar de la tienda en formato binario JPEG/PNG
app.get('/api/stores/:id/avatar.jpg', (req, res) => {
  try {
    const store = db.getStoreById(req.params.id);
    if (!store || !store.avatar) {
      return res.sendFile(path.join(rootDir, 'public', 'icons', 'app-icon-commerce.jpg'));
    }

    const img = store.avatar;
    if (img.startsWith('data:image/')) {
      const commaIdx = img.indexOf(',');
      if (commaIdx !== -1) {
        const header = img.substring(0, commaIdx);
        const mimeMatch = header.match(/^data:([^;]+);base64/);
        const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';
        const base64Data = img.substring(commaIdx + 1);
        const buffer = Buffer.from(base64Data, 'base64');
        res.setHeader('Content-Type', mimeType);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.send(buffer);
      }
    }

    if (img.startsWith('http://') || img.startsWith('https://')) {
      return res.redirect(302, img);
    }

    const cleanPath = img.replace(/^\/+/, '');
    const localFile = path.join(rootDir, cleanPath);
    if (fs.existsSync(localFile)) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.sendFile(localFile);
    }

    return res.sendFile(path.join(rootDir, 'public', 'icons', 'app-icon-commerce.jpg'));
  } catch (err) {
    console.error('Error sirviendo avatar.jpg:', err);
    return res.sendFile(path.join(rootDir, 'public', 'icons', 'app-icon-commerce.jpg'));
  }
});

// Inyección dinámica de Meta Tags Open Graph (Vista Previa con Miniatura en WhatsApp/Redes Sociales)
app.get('/', (req, res, next) => {
  const videoId = req.query.v;
  const storeId = req.query.store;

  if (!videoId && !storeId) {
    return next();
  }

  const indexPath = path.join(rootDir, 'public', 'index.html');
  fs.readFile(indexPath, 'utf8', (err, html) => {
    if (err) return next();

    const host = req.get('host') || 'localhost:4000';
    const proto = req.headers['x-forwarded-proto'] || (req.secure ? 'https' : 'http');
    const baseUrl = `${proto}://${host}`;

    let ogTitle = 'Vitrina Colombia - Tu vitrina digital, pedidos al chat directo';
    let ogDesc = 'Compra y vende productos directamente por WhatsApp sin intermediarios ni comisiones.';
    let ogImage = `${baseUrl}/icons/vitrinaspot-brand-logo.jpg?v=27.3`;
    let ogUrl = `${baseUrl}/`;

    if (videoId) {
      const video = db.getVideoById(videoId);
      if (video) {
        ogTitle = `${video.title} - ${video.priceFormatted || ('$' + Number(video.price || 0).toLocaleString('es-CO') + ' COP')} | Vitrina`;
        ogDesc = `Vendido por "${video.storeName}" en ${video.city || 'Colombia'}. ${video.delivery ? `(${video.delivery}). ` : ''}Toca aquí para ver fotos y contactar por WhatsApp.`;
        ogUrl = `${baseUrl}/?v=${encodeURIComponent(video.id)}`;
        ogImage = `${baseUrl}/api/videos/${encodeURIComponent(video.id)}/thumbnail.jpg`;
      }
    } else if (storeId) {
      const store = db.getStoreById(storeId);
      if (store) {
        ogTitle = `Tienda ${store.name} - Catálogo Oficial | Vitrina`;
        ogDesc = `Explora los productos de ${store.name} en ${store.city || 'Colombia'}. Contacta directamente a su WhatsApp.`;
        ogUrl = `${baseUrl}/?store=${encodeURIComponent(store.id)}`;
        ogImage = `${baseUrl}/api/stores/${encodeURIComponent(store.id)}/avatar.jpg`;
      }
    }

    const cleanStr = str => (str || '').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    // Limpiar etiquetas meta Open Graph previas para que los crawlers lean las etiquetas dinámicas sin conflictos
    let cleanHtml = html
      .replace(/<meta\s+property="og:[^"]*"\s+content="[^"]*"\s*\/?>\s*/gi, '')
      .replace(/<meta\s+name="twitter:[^"]*"\s+content="[^"]*"\s*\/?>\s*/gi, '')
      .replace(/<title>.*?<\/title>\s*/gi, '');

    const dynamicTags = `  <title>${cleanStr(ogTitle)}</title>
  <!-- VISTA PREVIA OFICIAL EN WHATSAPP Y REDES SOCIALES (OPEN GRAPH) -->
  <meta property="og:type" content="product">
  <meta property="og:site_name" content="Vitrina Colombia">
  <meta property="og:title" content="${cleanStr(ogTitle)}">
  <meta property="og:description" content="${cleanStr(ogDesc)}">
  <meta property="og:image" content="${cleanStr(ogImage)}">
  <meta property="og:image:secure_url" content="${cleanStr(ogImage)}">
  <meta property="og:image:type" content="image/jpeg">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:url" content="${cleanStr(ogUrl)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${cleanStr(ogTitle)}">
  <meta name="twitter:description" content="${cleanStr(ogDesc)}">
  <meta name="twitter:image" content="${cleanStr(ogImage)}">\n`;

    const injectedHtml = cleanHtml.replace('<head>', `<head>\n${dynamicTags}`);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('X-Robots-Tag', 'all, index, follow');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    return res.send(injectedHtml);
  });
});

app.use(express.static(path.join(rootDir, 'public')));
app.use('/uploads', express.static(uploadsDir));

// Configuración de Multer para subida de videos y fotos de perfil/miniaturas
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    if (file.fieldname === 'video') {
      cb(null, videosDir);
    } else {
      cb(null, thumbsDir);
    }
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    const cleanName = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    cb(null, `${Date.now()}_${cleanName}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 300 * 1024 * 1024 } // Hasta 300MB
});

// ==========================================
// RUTAS PÚBLICAS LEGALES & GOOGLE PLAY COMPLIANCE
// ==========================================
app.get('/privacidad', (req, res) => {
  res.sendFile(path.join(rootDir, 'public', 'privacidad.html'));
});

app.get('/politicas', (req, res) => {
  res.sendFile(path.join(rootDir, 'public', 'privacidad.html'));
});

app.get('/eliminar-cuenta', (req, res) => {
  res.sendFile(path.join(rootDir, 'public', 'eliminar-cuenta.html'));
});

// ==========================================
// 1. RUTAS DE VIDEOS Y FEED COMERCIAL
// ==========================================

// Obtener feed de videos con filtros de ciudad, categoría, búsqueda y tienda (Aleatorio Ponderado)
app.get('/api/videos', (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  const { city, category, q, storeId } = req.query;
  const videos = db.getVideos({ city, category, q, storeId });
  res.json(videos);
});

// Obtener detalle de un video e incrementar vistas
app.get('/api/videos/:id', (req, res) => {
  const video = db.getVideoById(req.params.id);
  if (!video) return res.status(404).json({ error: 'Video no encontrado' });
  res.json(video);
});

// Registrar clic al botón de WhatsApp
app.post('/api/videos/:id/whatsapp-click', (req, res) => {
  const clicks = db.recordWhatsAppClick(req.params.id);
  res.json({ success: true, clicks, totalTelemetry: db.getConfig().telemetry.totalWhatsAppClicks });
});

// Dar Like o Quitar Like a un video / producto comercial
app.post('/api/videos/:id/like', (req, res) => {
  const action = req.body && req.body.action === 'unlike' ? 'unlike' : 'like';
  const likes = db.toggleLike(req.params.id, action);
  res.json({ success: true, likes, action });
});

// Enviar Regalo Virtual animado (SpotCoins / SpotPlay)
app.post('/api/videos/:id/gift', (req, res) => {
  const giftsCount = db.addGift(req.params.id, req.body || {});
  res.json({ success: true, giftsCount });
});

// Obtener comentarios de un video en tiempo real
app.get('/api/videos/:id/comments', (req, res) => {
  const video = db.getVideoById(req.params.id);
  if (!video) return res.status(404).json({ error: 'Video no encontrado' });
  res.json(video.comments || []);
});

// Proxy seguro de imágenes para generación de Canvas / Web Share sin bloqueo CORS
app.get('/api/image-proxy', async (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl || (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://'))) {
    return res.status(400).json({ error: 'URL de imagen no válida' });
  }

  try {
    const response = await fetch(targetUrl, {
      headers: {
        'User-Agent': 'VitrinaSpot-ImageProxy/1.0',
        'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
      }
    });

    if (!response.ok) {
      return res.status(response.status).end();
    }

    const contentType = response.headers.get('content-type') || 'image/jpeg';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400');
    
    const arrayBuffer = await response.arrayBuffer();
    res.send(Buffer.from(arrayBuffer));
  } catch (err) {
    console.error('Error proxying image:', err.message);
    res.status(500).json({ error: 'No se pudo cargar la imagen' });
  }
});

// Agregar comentario a un video con verificación de cliente
app.post('/api/videos/:id/comments', (req, res) => {
  const { text, author, avatar, isStoreOwner, isVerifiedBuyer } = req.body;
  if (!text || text.trim() === '') {
    return res.status(400).json({ error: 'El comentario no puede estar vacío.' });
  }

  const cleanAuthor = author ? author.trim() : 'Comprador Anónimo';
  const isVerified = Boolean(isVerifiedBuyer) || (cleanAuthor !== 'Comprador Anónimo' && cleanAuthor !== 'Usuario VitrinaSpot');

  const comment = {
    id: `c-${Date.now()}`,
    author: cleanAuthor,
    avatar: avatar || 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=100&auto=format&fit=crop&q=80',
    text: text.trim(),
    isStoreOwner: Boolean(isStoreOwner),
    isVerifiedBuyer: isVerified,
    createdAt: new Date().toISOString()
  };

  const added = db.addComment(req.params.id, comment);
  if (!added) return res.status(404).json({ error: 'Video no encontrado' });
  res.status(201).json(comment);
});

// ==========================================
// 2.5 FILTRO PREVENTIVO DE PALABRAS PROHIBIDAS (NIVEL 3)
// ==========================================
const PROHIBITED_WORDS = [
  // Contenido para adultos / erótico explícito
  'porno', 'pornografia', 'pornografía', 'xxx', 'sexo', 'erotico', 'erótico', 'erotica', 'erótica',
  'prostituta', 'prostitutas', 'prepago', 'prepagos', 'escort', 'escorts', 'onlyfans', 'webcam', 'camgirl',
  'desnudo', 'desnudos', 'desnuda', 'desnudas', 'vagina', 'pene', 'tetas', 'follar',
  // Armas y violencia
  'arma de fuego', 'armas de fuego', 'pistola', 'pistolas', 'revolver', 'revólver', 'escopeta', 'escopetas',
  'fusil', 'fusiles', 'balas', 'municion', 'munición', 'municiones', 'granada', 'explosivo', 'explosivos',
  'sicario', 'asesinato', 'homicidio',
  // Drogas y estupefacientes
  'cocaina', 'cocaína', 'marihuana', 'weed', 'cannabis', 'tusi', 'popper', 'bazuco', 'heroina', 'heroína',
  'drogas ilicitas', 'drogas ilícitas', 'perico',
  // Estafas y captación ilegal
  'piramide', 'pirámide', 'dinero facil', 'dinero fácil', 'ganar dinero sin trabajar', 'inversion milagrosa',
  'inversión milagrosa', 'esquema ponzi', 'clonar tarjetas', 'hackear whatsapp',
  // Alcohol, bebidas embriagantes, tabaco y vapeadores (Políticas Google Play / AdMob)
  'cerveza', 'cervezas', 'sixpack', 'six pack', 'licor', 'licores', 'licorera', 'aguardiente',
  'ron', 'whisky', 'whiskey', 'vodka', 'tequila', 'ginebra', 'brandy', 'vino', 'vinos',
  'champagne', 'champana', 'champaña', 'smirnoff', 'heineken', 'budweiser', 'club colombia',
  'cigarrillo', 'cigarrillos', 'tabaco', 'vaper', 'vapers', 'vape', 'vapeador', 'vapeadores', 'nicotina'
];

function checkProhibitedText(text) {
  if (!text) return null;
  const normalized = text.toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, ""); // elimina tildes para búsqueda uniforme
  
  for (const word of PROHIBITED_WORDS) {
    const normWord = word.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`(^|[^a-z0-9])${normWord}([^a-z0-9]|$)`, 'i');
    if (regex.test(normalized)) {
      return word;
    }
  }
  return null;
}

// Reportar video a moderación comunitaria (Nivel 1)
app.post('/api/videos/:id/report', (req, res) => {
  const { reason, details } = req.body;
  const rep = db.reportVideo({ 
    videoId: req.params.id, 
    reason: reason || 'Contenido inadecuado',
    details: details || ''
  });
  res.json({ 
    success: true, 
    message: 'Reporte recibido. Gracias por cuidar nuestra comunidad y mantener limpia la vitrina.', 
    report: rep 
  });
});

// 🛡️ ESCUDO ANTI-BOTS Y CUPO DIARIO SILENCIOSO (3 GRATIS + HASTA 3 CON ANUNCIO BONIFICADO / DÍA)
const VITRINA_DAILY_FREE_SPOTS = 3;
const VITRINA_MAX_DAILY_AD_UNLOCKS = 3;
const VITRINA_COOLDOWN_MS = 45 * 1000;
const vitrinaIpUploads = new Map();
const pendingAdChallenges = new Map(); // storeId -> startedAt

function getVitrinaTodayKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function isExemptOwnerStore(store) {
  if (!store) return false;
  const email = String(store.email || '').trim().toLowerCase();
  const uid = String(store.spotPlayUid || '').trim();
  const name = String(store.name || '').trim().toLowerCase();
  return (
    store.id === 'store-1795407496512' ||
    uid === 'me' ||
    uid === 'user-1794726360816' ||
    email === 'leonardoescarlata6@gmail.com' ||
    name === 'leon variedades'
  );
}

function checkVitrinaIpBurst(req) {
  const ip = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'local').toString().split(',')[0].trim();
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const entry = vitrinaIpUploads.get(ip);
  if (!entry || now - entry.start > windowMs) {
    vitrinaIpUploads.set(ip, { start: now, count: 1 });
    return true;
  }
  if (entry.count >= 15) return false;
  entry.count += 1;
  return true;
}

// Endpoint voluntario para iniciar y completar 1 anuncio bonificado (+1 spot extra hoy, máx 3 al día)
app.post('/api/videos/reward-unlock', (req, res) => {
  const { storeId, action } = req.body || {};
  if (!storeId) return res.status(400).json({ error: 'Falta identificar la tienda.' });
  const store = db.getStoreById(storeId);
  if (!store) return res.status(404).json({ error: 'Tienda no encontrada.' });

  const todayKey = getVitrinaTodayKey();
  const dq = (store.dailyQuota && store.dailyQuota.dateKey === todayKey)
    ? store.dailyQuota
    : { dateKey: todayKey, uploadsUsed: 0, unlocksGranted: 0, lastUploadAt: 0 };

  if (dq.unlocksGranted >= VITRINA_MAX_DAILY_AD_UNLOCKS) {
    return res.status(429).json({
      error: 'Ya utilizaste los 3 desbloqueos publicitarios disponibles por hoy.'
    });
  }

  if (action === 'start') {
    pendingAdChallenges.set(store.id, Date.now());
    return res.json({ ok: true, durationSeconds: 15 });
  }

  if (action === 'complete') {
    const startedAt = pendingAdChallenges.get(store.id) || 0;
    if (!startedAt || Date.now() - startedAt < 13000) {
      return res.status(400).json({ error: 'Debes ver el anuncio completo hasta finalizar la cuenta regresiva.' });
    }
    pendingAdChallenges.delete(store.id);
    const nextQuota = {
      ...dq,
      dateKey: todayKey,
      unlocksGranted: Math.min(VITRINA_MAX_DAILY_AD_UNLOCKS, (Number(dq.unlocksGranted) || 0) + 1),
    };
    db.updateStore(store.id, { dailyQuota: nextQuota });
    return res.json({
      ok: true,
      unlocksGranted: nextQuota.unlocksGranted,
      remainingUnlocks: VITRINA_MAX_DAILY_AD_UNLOCKS - nextQuota.unlocksGranted,
    });
  }

  return res.status(400).json({ error: 'Acción inválida.' });
});

// Subir nuevo anuncio comercial (Paquete de 7 Fotos Gratis o Video)
app.post('/api/videos', upload.fields([
  { name: 'coverPhoto', maxCount: 1 },
  { name: 'photo1', maxCount: 1 },
  { name: 'photo2', maxCount: 1 },
  { name: 'photo3', maxCount: 1 },
  { name: 'photo4', maxCount: 1 },
  { name: 'photo5', maxCount: 1 },
  { name: 'photo6', maxCount: 1 },
  { name: 'photo7', maxCount: 1 },
  { name: 'video', maxCount: 1 }
]), async (req, res) => {
  try {
    const detailPhotos = [];
    const photoFields = ['coverPhoto', 'photo1', 'photo2', 'photo3', 'photo4', 'photo5', 'photo6', 'photo7'];
    for (const fName of photoFields) {
      if (req.files && req.files[fName] && req.files[fName].length > 0) {
        const fileObj = req.files[fName][0];
        detailPhotos.push(await persistUploadedImage(fileObj.path));
      }
    }

    const videoFile = (req.files && req.files.video && req.files.video.length > 0) ? req.files.video[0] : null;

    if (detailPhotos.length === 0 && !videoFile) {
      return res.status(400).json({ error: 'Debes seleccionar al menos la foto principal del producto.' });
    }

    const {
      storeId,
      storeName,
      whatsapp,
      telegram,
      title,
      description,
      category,
      city,
      price,
      delivery,
      keywords,
      promoBadge,
      duration
    } = req.body;

    // 🛡️ Nivel 3: Filtro Preventivo de Palabras Prohibidas
    const textToScan = `${title || ''} ${description || ''} ${keywords || ''}`;
    const prohibitedWord = checkProhibitedText(textToScan);
    if (prohibitedWord) {
      return res.status(400).json({
        error: `⚠️ Tu anuncio contiene términos no permitidos según nuestras políticas de seguridad comunitaria: "${prohibitedWord}". Por favor corrige el texto.`
      });
    }

    // Buscar o crear tienda asociada con su WhatsApp
    let store = null;
    if (storeId) {
      store = db.getStoreById(storeId);
    }

    if (!store && whatsapp) {
      let cleanWa = whatsapp.replace(/[^0-9]/g, '');
      if (cleanWa.length === 10 && !cleanWa.startsWith('57')) {
        cleanWa = `+57${cleanWa}`;
      } else if (!cleanWa.startsWith('+')) {
        cleanWa = `+${cleanWa}`;
      }

      // Buscar si ya existe tienda con este whatsapp
      store = db.getStores().find(s => s.whatsapp === cleanWa);
      if (!store) {
        store = db.createStore({
          name: storeName || 'Mi Tienda Comercial',
          whatsapp: cleanWa,
          telegram: telegram ? telegram.trim() : '',
          city: city || 'Bogotá'
        });
      }
    }

    if (!store) {
      store = db.getStores()[0]; // Fallback
    }

    if (store && telegram !== undefined && telegram.trim() && store.telegram !== telegram.trim()) {
      store.telegram = telegram.trim();
      db.updateStore(store.id, { telegram: store.telegram });
    }

    // 🛡️ Verificación silenciosa Anti-Bots + 3 spots gratis al día + 3 con anuncio bonificado
    if (req.body.website_hp && String(req.body.website_hp).trim() !== '') {
      return res.status(403).json({ error: 'Solicitud automatizada bloqueada.' });
    }
    if (!isExemptOwnerStore(store)) {
      if (!checkVitrinaIpBurst(req)) {
        return res.status(429).json({
          error: '⏳ Demasiados intentos seguidos desde esta conexión. Intenta en unos minutos.'
        });
      }
      const todayKey = getVitrinaTodayKey();
      const dq = (store.dailyQuota && store.dailyQuota.dateKey === todayKey)
        ? store.dailyQuota
        : { dateKey: todayKey, uploadsUsed: 0, unlocksGranted: 0, lastUploadAt: 0 };

      const elapsed = Date.now() - (Number(dq.lastUploadAt) || 0);
      if (dq.lastUploadAt && elapsed < VITRINA_COOLDOWN_MS) {
        const waitSec = Math.max(1, Math.ceil((VITRINA_COOLDOWN_MS - elapsed) / 1000));
        return res.status(429).json({
          error: `⏳ Por seguridad anti-spam, espera ${waitSec}s antes de publicar tu siguiente producto.`
        });
      }

      const allowedToday = VITRINA_DAILY_FREE_SPOTS + (Number(dq.unlocksGranted) || 0);
      const usedToday = Number(dq.uploadsUsed) || 0;
      const unlocksUsed = Number(dq.unlocksGranted) || 0;

      if (usedToday >= allowedToday) {
        if (unlocksUsed < VITRINA_MAX_DAILY_AD_UNLOCKS) {
          return res.status(429).json({
            requiresRewardedAd: true,
            storeId: store.id,
            nextSpotNumber: usedToday + 1,
            remainingUnlocks: VITRINA_MAX_DAILY_AD_UNLOCKS - unlocksUsed,
            error: 'Mira un anuncio corto para desbloquear +1 publicación adicional hoy.'
          });
        }
        return res.status(429).json({
          error: '🛡️ Ya completaste todas tus publicaciones disponibles por hoy. ¡Mañana se renovarán tus espacios gratuitos!'
        });
      }
    }

    // Miniatura por defecto
    const defaultThumb = detailPhotos.length > 0 
      ? detailPhotos[0] 
      : 'https://images.unsplash.com/photo-1472851294608-062f824d29cc?w=800&auto=format&fit=crop&q=80';

    const durSec = parseInt(duration, 10) || 15;
    const durLabel = durSec < 60 ? `0:${durSec < 10 ? '0' : ''}${durSec}` : '1:00';

    const numPrice = Number(price);
    const isCommercial = req.body.videoType === 'product' || (!isNaN(numPrice) && numPrice > 0);
    const isUsLocation = /miami|florida|york|california|texas|houston|orlando|angeles|usa|estados unidos/i.test(city || store.city || '');
    const currency = req.body.currency || (isUsLocation ? 'USD' : 'COP');
    const priceFormatted = isCommercial && !isNaN(numPrice) && numPrice > 0
      ? (currency === 'USD' ? `$${numPrice.toLocaleString('en-US')} USD` : `$${numPrice.toLocaleString('es-CO')} COP`)
      : (req.body.videoType === 'product' ? 'Cotización Gratis / A convenir' : '');

    // Soporte para los 4 paquetes comerciales de VitrinaSpot:
    // 1. photos_5: Fijo permanente hasta que el propio vendedor lo elimine
    // 2. boost_standard: Anuncio fijo + 3 días de impulso estándar
    // 3. boost_extreme: Anuncio fijo + 7 días de SPOT VIP (posición #1 e historias)
    // 4. membership_pro: Tienda verificada Pro (⚠️ no incluye impulsos)
    // Duración y configuraciones dinámicas configuradas por el Administrador
    const platformConfig = db.getConfig();
    const currentPricing = platformConfig.pricing || {};

    // 🚀 Modelo Comercial: spots gratis de hasta 7 fotos por tienda
    // Al superar los spots incluidos, la publicación permanente está respaldada por la membresía
    const isDiamante = req.body.paidPlan === 'boost_diamante' || req.body.paidPlan === 'boost_extreme' || req.body.paidPlan === 'photos_5_spot' || req.body.paidPlan === 'photos_7_spot' || req.body.paidPlan === 'spot_boost_diamante' || req.body.hasSpot === 'true';
    const isPlatino = req.body.paidPlan === 'boost_platino' || req.body.paidPlan === 'spot_boost_platino';
    const isStandard = req.body.paidPlan === 'boost_standard' || req.body.paidPlan === 'spot_boost_standard' || req.body.isStandardBoost === 'true';
    const wantsBoost = isDiamante || isPlatino || isStandard;
    const isSpotPermanent = req.body.paidPlan === 'spot_permanent' || req.body.paidPlan === 'spot_permanent_pack';

    const storeVideos = db.getVideosByStoreId(store.id);
    const freeQuota = Number(currentPricing.free_spots_quota) || 5;
    const isMembershipActive = Boolean(
      store.hasMembership && 
      store.membershipExpiresAt && 
      new Date(store.membershipExpiresAt) > new Date()
    );
    const memLimit = Number(store.membershipProductLimit) || Number(currentPricing.membership_product_limit) || 100;
    const hasMembershipQuota = isMembershipActive && storeVideos.length < memLimit;
    const hasFreeQuota = storeVideos.length < freeQuota;

    // 🚀 MODELO 100% GRATUITO PARA COMERCIOS (MONETIZACIÓN CON GOOGLE ADMOB)
    // Cualquier negocio puede publicar spots permanentes de hasta 7 fotos sin límite ni cobros
    const isStandardFree = true;
    const hasValidTx = true;

    const isBoosted = Boolean(wantsBoost && hasValidTx);
    let boostExpiry = null;
    let boostDays = 0;
    let boostLevel = 'none';

    if (isDiamante) {
      boostDays = Number(currentPricing.boost_diamante_days) || Number(currentPricing.boost_extreme_days) || 8;
      boostLevel = 'diamante';
    } else if (isPlatino) {
      boostDays = Number(currentPricing.boost_platino_days) || 5;
      boostLevel = 'platino';
    } else if (isStandard) {
      boostDays = Number(currentPricing.boost_standard_days) || 2;
      boostLevel = 'standard';
    }

    if (isBoosted) {
      boostExpiry = new Date(Date.now() + boostDays * 24 * 60 * 60 * 1000).toISOString();
      store.hasSpot = true;
      store.spotExpiresAt = boostExpiry;
      store.boostLevel = boostLevel;
      db.updateStore(store.id, { hasSpot: true, spotExpiresAt: boostExpiry, boostLevel: store.boostLevel });
    }

    const uploadedVideoUrl = await persistUploadedVideo(videoFile);

    const newVideo = {
      id: `vid-${Date.now()}`,
      storeId: store.id,
      storeName: store.name,
      storeAvatar: store.avatar,
      storeVerified: store.verified,
      storeTelegram: store.telegram || (telegram ? telegram.trim() : ''),
      hasSpot: isBoosted,
      spotExpiresAt: isBoosted ? boostExpiry : null,
      boostLevel: isBoosted ? boostLevel : 'none',
      isPermanent: true, // Fijo indefinido hasta que el propio vendedor lo elimine
      title: title || 'Producto en la Vitrina',
      description: description || 'Contáctanos al chat directo para consultar disponibilidad y pedidos.',
      category: category || 'Emprendimientos',
      city: city || store.city || 'Bogotá',
      videoType: req.body.videoType || (isCommercial ? 'product' : 'entertainment'),
      price: !isNaN(numPrice) ? numPrice : 0,
      currency,
      priceFormatted,
      delivery: isCommercial ? (delivery || '🛵 Domicilio Gratis') : null,
      giftsCount: 140,
      keywords: keywords || '',
      promoBadge: promoBadge && promoBadge !== 'none' ? promoBadge : null,
      videoUrl: uploadedVideoUrl,
      thumbnailUrl: defaultThumb,
      detailPhotos,
      photos: detailPhotos,
      duration: durSec,
      durationLabel: durLabel,
      views: 1,
      likes: 0,
      whatsappClicks: 0,
      savedCount: 0,
      status: 'active',
      paidPlan: req.body.paidPlan || '15s',
      transactionId: req.body.transactionId || null,
      createdAt: new Date().toISOString(),
      comments: []
    };

    db.addVideo(newVideo);

    // Registrar subida en el contador diario silencioso de la tienda
    if (store && !isExemptOwnerStore(store)) {
      const todayKey = getVitrinaTodayKey();
      const prevDq = (store.dailyQuota && store.dailyQuota.dateKey === todayKey)
        ? store.dailyQuota
        : { dateKey: todayKey, uploadsUsed: 0, unlocksGranted: 0, lastUploadAt: 0 };
      db.updateStore(store.id, {
        dailyQuota: {
          dateKey: todayKey,
          uploadsUsed: (Number(prevDq.uploadsUsed) || 0) + 1,
          unlocksGranted: Number(prevDq.unlocksGranted) || 0,
          lastUploadAt: Date.now(),
        }
      });
    }

    if (isStandardFree) {
      db.addTransaction({
        storeId: store.id,
        storeName: store.name,
        type: 'free_product_upload',
        typeLabel: `Publicación Gratuita de Producto: ${newVideo.title}`,
        amount: 0,
        method: 'free_standard',
        status: 'approved'
      });
    }

    if (isBoosted) {
      db.recalculateStoreBoost(store.id);
    }

    const updatedVideos = db.getVideosByStoreId(store.id);
    const updatedWelcomeStatus = db.getStoreWelcomeStatus(store.id);
    const currentStoreData = db.getStoreById(store.id) || store;
    const enrichedStore = {
      ...currentStoreData,
      isMembershipActive,
      productsCount: updatedVideos.length,
      membershipProductLimit: memLimit,
      welcome_status: updatedWelcomeStatus
    };

    res.status(201).json({ success: true, video: newVideo, store: enrichedStore });

    // Optimizar video automáticamente a H.264 FastStart para reproducción ultra fluida en móviles
    if (videoFile && videoFile.filename) {
      optimizeVideoAsync(path.join(videosDir, videoFile.filename));
    }
  } catch (err) {
    console.error('Error subiendo video comercial:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Error al procesar el archivo.' });
    }
  }
});

// Eliminar video
app.delete('/api/videos/:id', (req, res) => {
  const { storeId } = req.query;
  const deleted = db.deleteVideo(req.params.id, storeId || 'admin');
  if (deleted) {
    res.json({ success: true, message: 'Video eliminado con éxito.' });
  } else {
    res.status(404).json({ error: 'Video no encontrado o no tienes permiso.' });
  }
});

// Editar video / producto comercial (Blindaje Total de SPOT Pagado, Likes y Vistas)
app.put('/api/videos/:id', express.json({ limit: '50mb' }), (req, res) => {
  try {
    const adminToken = req.headers['x-admin-token'];
    const isAdmin = (adminToken && adminToken === db.getConfig().admin?.token) || req.body.storeId === 'admin';
    const { storeId, title, price, delivery, category, city, description, keywords, photos, detailPhotos, thumbnailUrl } = req.body;
    const video = db.getVideoById(req.params.id);
    if (!video) {
      return res.status(404).json({ error: 'Producto no encontrado.' });
    }
    if (!isAdmin && video.storeId !== storeId) {
      return res.status(403).json({ error: 'No tienes permiso para modificar este producto.' });
    }

    // 🛡️ Nivel 3: Filtro Preventivo de Palabras Prohibidas
    const textToScan = `${title || ''} ${description || ''} ${keywords || ''}`;
    const prohibitedWord = checkProhibitedText(textToScan);
    if (prohibitedWord) {
      return res.status(400).json({
        error: `⚠️ Tu edición contiene términos no permitidos según nuestras políticas comunitarias: "${prohibitedWord}". Por favor corrige el texto.`
      });
    }

    const updates = {};
    if (typeof title === 'string' && title.trim()) updates.title = title.trim();
    if (price !== undefined && price !== null) {
      const numPrice = Number(price);
      const isUsLocation = /miami|florida|york|california|texas|houston|orlando|angeles|usa|estados unidos/i.test(city || video.city || '');
      const currency = req.body.currency || video.currency || (isUsLocation ? 'USD' : 'COP');
      updates.currency = currency;
      updates.price = !isNaN(numPrice) ? Math.max(0, numPrice) : 0;
      updates.priceFormatted = updates.price > 0
        ? (currency === 'USD' ? `$${updates.price.toLocaleString('en-US')} USD` : `$${updates.price.toLocaleString('es-CO')} COP`)
        : 'Cotización Gratis / A convenir';
    }
    if (typeof delivery === 'string' && delivery.trim()) updates.delivery = delivery.trim();
    if (typeof category === 'string' && category.trim()) updates.category = category.trim();
    if (typeof city === 'string' && city.trim()) updates.city = city.trim();
    if (typeof description === 'string') updates.description = description.trim();
    if (keywords !== undefined && typeof keywords === 'string') updates.keywords = keywords.trim();

    // Actualización y sincronización de fotos
    const rawPhotos = Array.isArray(photos) ? photos : (Array.isArray(detailPhotos) ? detailPhotos : null);
    if (rawPhotos) {
      const clean = rawPhotos.filter(p => typeof p === 'string' && p.trim().length > 0);
      updates.photos = clean;
      updates.detailPhotos = clean;
      updates.thumbnailUrl = clean.length > 0 ? clean[0] : (thumbnailUrl || '');
    }

    // Si el video estaba pausado por fotos/contenido y se edita, se reactiva
    if (video.moderationStatus === 'rejected_needs_fix') {
      updates.moderationStatus = 'active';
      updates.moderationReason = null;
      updates.reportCount = 0;
    }

    // db.updateVideo preserva hasSpot, spotExpiresAt, photos, views, likes, etc.
    const updated = db.updateVideo(req.params.id, updates);
    res.json({ success: true, message: 'Producto actualizado con éxito.', video: updated });
  } catch (err) {
    console.error('Error al actualizar producto:', err);
    res.status(500).json({ error: 'Error del servidor al actualizar el producto.' });
  }
});

// ==========================================
// 2.6 MODERACIÓN Y SEGURIDAD COMUNITARIA (NIVEL 2)
// ==========================================

// Obtener items de moderación para el panel de Administrador
app.get('/api/admin/moderation', (req, res) => {
  const token = req.headers['x-admin-token'];
  if (token !== db.getConfig().admin.token) {
    return res.status(401).json({ error: 'No autorizado.' });
  }
  const items = db.getModerationItems();
  res.json({ success: true, items });
});

// Ejecutar acción de moderación desde el panel de Administrador
app.post('/api/admin/videos/:id/moderate', (req, res) => {
  const token = req.headers['x-admin-token'];
  if (token !== db.getConfig().admin.token) {
    return res.status(401).json({ error: 'No autorizado.' });
  }
  const { action, adminReason } = req.body;
  const video = db.moderateVideo(req.params.id, action, adminReason);
  if (!video) return res.status(404).json({ error: 'Spot no encontrado.' });
  res.json({ success: true, message: 'Acción de moderación aplicada con éxito.', video });
});

// Reactivar spot con fotos corregidas por el comerciante (Segunda Oportunidad sin volver a pagar)
app.post('/api/videos/:id/fix-rejected', upload.fields([
  { name: 'coverPhoto', maxCount: 1 },
  { name: 'photo1', maxCount: 1 },
  { name: 'photo2', maxCount: 1 },
  { name: 'photo3', maxCount: 1 },
  { name: 'photo4', maxCount: 1 },
  { name: 'photo5', maxCount: 1 },
  { name: 'photo6', maxCount: 1 },
  { name: 'photo7', maxCount: 1 }
]), async (req, res) => {
  try {
    const { storeId, title, price, description } = req.body;
    const video = db.getVideoById(req.params.id);
    if (!video || video.storeId !== storeId) {
      return res.status(403).json({ error: 'No autorizado para modificar este spot.' });
    }

    const detailPhotos = [...(video.detailPhotos || [])];
    const photoFields = ['coverPhoto', 'photo1', 'photo2', 'photo3', 'photo4', 'photo5', 'photo6', 'photo7'];
    for (let i = 0; i < photoFields.length; i++) {
      const fName = photoFields[i];
      if (req.files && req.files[fName] && req.files[fName].length > 0) {
        const fileObj = req.files[fName][0];
        detailPhotos[i] = await persistUploadedImage(fileObj.path);
      }
    }

    const cleanPhotos = detailPhotos.filter(Boolean);
    const updates = {
      detailPhotos: cleanPhotos,
      thumbnailUrl: cleanPhotos[0] || video.thumbnailUrl,
      title: title ? title.trim() : video.title,
      price: price ? Number(price) : video.price,
      description: description ? description.trim() : video.description,
      moderationStatus: 'active',
      moderationReason: null,
      reportCount: 0
    };

    const fixed = db.fixRejectedVideo(video.id, storeId, updates);
    res.json({ 
      success: true, 
      message: '¡Fotos corregidas con éxito! Tu anuncio ha sido reactivado en la vitrina pública sin costo adicional.', 
      video: fixed 
    });
  } catch (err) {
    console.error('Error corrigiendo fotos de spot:', err);
    res.status(500).json({ error: 'Error al actualizar fotos.' });
  }
});

// Subir foto individual para gestor de fotos de SPOT
app.post('/api/upload-photo', upload.single('photo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Debes seleccionar una imagen.' });
    const photoUrl = await persistUploadedImage(req.file.path);
    res.json({ success: true, photoUrl });
  } catch (err) {
    console.error('Error al subir foto:', err);
    res.status(500).json({ error: 'Error del servidor al procesar la imagen.' });
  }
});

// Agregar o actualizar fotos de detalle de un anuncio
app.post('/api/videos/:id/photos', upload.single('photo'), async (req, res) => {
  try {
    const video = db.getVideoById(req.params.id);
    if (!video) return res.status(404).json({ error: 'Video no encontrado.' });
    if (!req.file) return res.status(400).json({ error: 'Debes seleccionar una imagen.' });

    const photoUrl = await persistUploadedImage(req.file.path);
    const photos = Array.isArray(video.detailPhotos) ? [...video.detailPhotos] : [];
    const index = parseInt(req.body.index, 10);

    if (!isNaN(index) && index >= 0 && index < 7) {
      photos[index] = photoUrl;
    } else {
      if (photos.length < 7) photos.push(photoUrl);
      else photos[photos.length - 1] = photoUrl;
    }

    const cleanPhotos = photos.filter(Boolean);
    const updated = db.updateVideo(video.id, {
      detailPhotos: cleanPhotos,
      photos: cleanPhotos,
      thumbnailUrl: cleanPhotos.length > 0 ? cleanPhotos[0] : ''
    });

    res.json({ success: true, message: 'Foto de detalle agregada con éxito.', video: updated });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al subir la foto de detalle.' });
  }
});

// Eliminar una foto de detalle específica
app.delete('/api/videos/:id/photos/:index', (req, res) => {
  try {
    const video = db.getVideoById(req.params.id);
    if (!video) return res.status(404).json({ error: 'Video no encontrado.' });
    const idx = parseInt(req.params.index, 10);
    const existingList = (Array.isArray(video.detailPhotos) && video.detailPhotos.length > 0)
      ? video.detailPhotos
      : (Array.isArray(video.photos) ? video.photos : []);

    if (isNaN(idx) || idx < 0 || !existingList || !existingList[idx]) {
      return res.status(400).json({ error: 'Índice de foto no válido.' });
    }

    const photos = [...existingList];
    const removedPhoto = photos.splice(idx, 1)[0];
    const cleanPhotos = photos.filter(Boolean);

    let newThumb = video.thumbnailUrl;
    if (newThumb === removedPhoto || !cleanPhotos.includes(newThumb)) {
      newThumb = cleanPhotos.length > 0 ? cleanPhotos[0] : '';
    }

    const updated = db.updateVideo(video.id, { 
      detailPhotos: cleanPhotos,
      photos: cleanPhotos,
      thumbnailUrl: newThumb
    });
    res.json({ success: true, message: 'Foto eliminada con éxito.', video: updated });
  } catch (err) {
    res.status(500).json({ error: 'Error al eliminar foto.' });
  }
});

// ==========================================
// 2. RUTAS DE TIENDAS Y PERFILES VENDEDORES
// ==========================================

// Listado de tiendas (para barra de historias / spots superiores)
app.get('/api/stores', (req, res) => {
  res.json(db.getStores());
});

// Detalle de tienda con su catálogo de videos
app.get('/api/stores/:id', (req, res) => {
  const store = db.getStoreById(req.params.id);
  if (!store) return res.status(404).json({ error: 'Tienda no encontrada.' });

  const storeVideos = db.getVideos({ storeId: store.id });
  const cfg = db.getConfig();
  const prc = cfg.pricing || {};
  const isMembershipActive = Boolean(
    store.hasMembership && 
    store.membershipExpiresAt && 
    new Date(store.membershipExpiresAt) > new Date()
  );
  const memLimit = Number(store.membershipProductLimit) || Number(prc.membership_product_limit) || 100;

  res.json({
    store: {
      ...store,
      isMembershipActive,
      productsCount: storeVideos.length,
      membershipProductLimit: memLimit,
      welcome_status: db.getStoreWelcomeStatus(store.id)
    },
    videos: storeVideos
  });
}

);

// Registrar nueva tienda de negocio
app.post('/api/stores', (req, res) => {
  const { name, whatsapp, email, city, password, acceptedRules, telegram, primaryChat, spotPlayUid } = req.body;
  if (!name || !whatsapp) {
    return res.status(400).json({ error: 'Nombre de tienda y WhatsApp son obligatorios.' });
  }
  if (!acceptedRules) {
    return res.status(400).json({ error: 'Debes aceptar las Políticas de Seguridad y las 4 Reglas de Oro para activar tu tienda en la Vitrina.' });
  }

  // Formatear WhatsApp a estándar internacional (+57, +1, +52, etc.)
  let cleanWhatsApp = whatsapp.replace(/[^0-9+]/g, '').trim();
  if (!cleanWhatsApp.startsWith('+')) {
    const digitsOnly = cleanWhatsApp.replace(/[^0-9]/g, '');
    const isUs = /miami|florida|york|california|texas|houston|orlando|angeles|usa|estados unidos/i.test(city || '');
    if (digitsOnly.length === 11 && digitsOnly.startsWith('1')) {
      cleanWhatsApp = `+${digitsOnly}`;
    } else if (digitsOnly.length === 12 && digitsOnly.startsWith('57')) {
      cleanWhatsApp = `+${digitsOnly}`;
    } else if (digitsOnly.length === 10) {
      cleanWhatsApp = isUs ? `+1${digitsOnly}` : `+57${digitsOnly}`;
    } else {
      cleanWhatsApp = `+${digitsOnly}`;
    }
  }

  const trimmedName = name.trim();
  const cleanEmail = email && typeof email === 'string' ? email.trim().toLowerCase() : '';
  const targetCity = city ? city.trim() : 'Bogotá';

  // Verificar si ya existe una tienda con este WhatsApp
  const stores = db.getStores();
  const existing = stores.find(s => {
    const sClean = (s.whatsapp || '').replace(/[^0-9]/g, '');
    const reqClean = cleanWhatsApp.replace(/[^0-9]/g, '');
    return sClean === reqClean;
  });

  // Validar que el nombre de la tienda no se repita en la misma ciudad
  const nameConflict = stores.find(s => {
    if (existing && s.id === existing.id) return false;
    const sName = (s.name || '').trim().toLowerCase();
    const sCity = (s.city || 'Bogotá').trim().toLowerCase();
    return sName === trimmedName.toLowerCase() && sCity === targetCity.toLowerCase();
  });

  if (nameConflict) {
    return res.status(400).json({ 
      error: `Nombre de tienda inválido: ya existe un negocio registrado como "${nameConflict.name}" en la ciudad de ${nameConflict.city}. A no ser que el filtro de ciudad sea diferente, debes ingresar un nombre de tienda diferente.` 
    });
  }

  if (existing) {
    return res.status(409).json({
      error: 'Ya existe una tienda registrada con este número de WhatsApp. Por seguridad, inicia sesión en "Ya tengo tienda" con tu contraseña o registra otro número.'
    });
  }

  const cleanSpotUid = (spotPlayUid && spotPlayUid !== 'guest') ? String(spotPlayUid).trim() : null;
  const newStore = db.createStore({
    name: trimmedName,
    whatsapp: cleanWhatsApp,
    email: cleanEmail,
    city: targetCity,
    password: password || '123',
    telegram: telegram ? telegram.trim() : '',
    primaryChat: primaryChat || 'whatsapp',
    spotPlayUid: cleanSpotUid,
    acceptedRules: true
  });

  res.status(201).json({ success: true, store: newStore });
});

// Iniciar sesión en tienda existente con WhatsApp y contraseña
app.post('/api/stores/login', (req, res) => {
  const { whatsapp, password, spotPlayUid } = req.body;
  if (!whatsapp) {
    return res.status(400).json({ error: 'Por favor ingresa tu número de WhatsApp.' });
  }

  const digitsOnly = whatsapp.replace(/[^0-9]/g, '');
  const stores = db.getStores();
  const store = stores.find(s => {
    const sDigits = (s.whatsapp || '').replace(/[^0-9]/g, '');
    return sDigits === digitsOnly || (digitsOnly.length >= 7 && (sDigits.endsWith(digitsOnly) || digitsOnly.endsWith(sDigits)));
  });

  if (!store) {
    return res.status(404).json({ error: 'No encontramos ninguna tienda registrada con ese número de WhatsApp. ¡Crea tu tienda gratis!' });
  }

  if (password && store.password && store.password !== password) {
    return res.status(401).json({ error: 'Contraseña incorrecta para esta tienda.' });
  }

  // Vincular automáticamente el UID de Spot Play para que la tienda quede abierta al volver a entrar
  const cleanSpotUid = (spotPlayUid && spotPlayUid !== 'guest') ? String(spotPlayUid).trim() : '';
  if (cleanSpotUid && store.spotPlayUid !== cleanSpotUid) {
    db.updateStore(store.id, { spotPlayUid: cleanSpotUid });
    store.spotPlayUid = cleanSpotUid;
  }

  const cfg = db.getConfig();
  const prc = cfg.pricing || {};
  const isMembershipActive = Boolean(
    store.hasMembership && 
    store.membershipExpiresAt && 
    new Date(store.membershipExpiresAt) > new Date()
  );
  const memLimit = Number(store.membershipProductLimit) || Number(prc.membership_product_limit) || 100;
  const storeVideos = db.getVideosByStoreId(store.id);

  res.json({
    success: true,
    store: {
      ...store,
      isMembershipActive,
      productsCount: storeVideos.length,
      membershipProductLimit: memLimit,
      welcome_status: db.getStoreWelcomeStatus(store.id)
    }
  });
});

// ==========================================
// SSO SPOT PLAY (CUENTA ÚNICA DEL ECOSISTEMA)
// ==========================================
app.post('/api/auth/sso-spotplay', (req, res) => {
  const { spotPlayUid, name, username, avatar, email, whatsapp, city } = req.body;
  if (!spotPlayUid) {
    return res.status(400).json({ error: 'Falta el identificador único de Spot Play (spotPlayUid).' });
  }

  const stores = db.getStores();
  // 1. Buscar si ya existe tienda vinculada por spotPlayUid o por email
  const isOwnerUid = spotPlayUid === 'me' || spotPlayUid === 'user-1794726360816';
  let store = stores.find(s => 
    s.spotPlayUid === spotPlayUid || 
    (isOwnerUid && (s.spotPlayUid === 'me' || s.spotPlayUid === 'user-1794726360816')) ||
    (email && s.email && s.email.toLowerCase() === email.toLowerCase())
  );

  // 2. Si no existe y aún no envía whatsapp, indicamos que se requiere completar WhatsApp y Ciudad
  if (!store && !whatsapp) {
    return res.json({
      success: true,
      exists: false,
      message: 'Usuario reconocido desde Spot Play. Requiere completar WhatsApp de ventas y Ciudad.',
      spotPlayData: { spotPlayUid, name, username, avatar, email }
    });
  }

  // 3. Si no existe y ya envió whatsapp, creamos la tienda inmediatamente
  if (!store && whatsapp) {
    let cleanWhatsApp = whatsapp.replace(/[^0-9+]/g, '').trim();
    if (!cleanWhatsApp.startsWith('+')) {
      const digitsOnly = cleanWhatsApp.replace(/[^0-9]/g, '');
      const isUs = /miami|florida|york|california|texas|houston|orlando|angeles|usa|estados unidos/i.test(city || '');
      if (digitsOnly.length === 11 && digitsOnly.startsWith('1')) {
        cleanWhatsApp = `+${digitsOnly}`;
      } else if (digitsOnly.length === 12 && digitsOnly.startsWith('57')) {
        cleanWhatsApp = `+${digitsOnly}`;
      } else if (digitsOnly.length === 10) {
        cleanWhatsApp = isUs ? `+1${digitsOnly}` : `+57${digitsOnly}`;
      } else {
        cleanWhatsApp = `+${digitsOnly}`;
      }
    }

    const storeName = (name || username || 'Mi Tienda').trim();
    store = db.addStore({
      name: storeName,
      whatsapp: cleanWhatsApp,
      city: city || 'Bogotá',
      avatar: avatar || null,
      email: email || null,
      spotPlayUid: spotPlayUid,
      password: `sso_${spotPlayUid.substring(0, 8)}`,
      description: `Vitrina Oficial vinculada con Spot Play.`
    });
  }

  // 4. Si ya existe, nos aseguramos de que tenga vinculado el spotPlayUid
  if (store && !store.spotPlayUid) {
    db.updateStore(store.id, { spotPlayUid });
    store.spotPlayUid = spotPlayUid;
  }

  const cfg = db.getConfig();
  const prc = cfg.pricing || {};
  const isMembershipActive = Boolean(
    store.hasMembership && 
    store.membershipExpiresAt && 
    new Date(store.membershipExpiresAt) > new Date()
  );
  const memLimit = Number(store.membershipProductLimit) || Number(prc.membership_product_limit) || 100;
  const storeVideos = db.getVideosByStoreId(store.id);

  res.json({
    success: true,
    exists: true,
    store: {
      ...store,
      isMembershipActive,
      productsCount: storeVideos.length,
      membershipProductLimit: memLimit,
      welcome_status: db.getStoreWelcomeStatus(store.id)
    }
  });
});

// Memoria volátil para códigos de recuperación OTP (expiran en 15 minutos)
const recoveryCodes = new Map();

// Solicitar código de recuperación por WhatsApp
app.post('/api/stores/forgot-password', (req, res) => {
  const { whatsapp, email } = req.body;
  const input = (whatsapp || email || '').trim();
  if (!input) {
    return res.status(400).json({ error: 'Por favor ingresa tu número de WhatsApp o correo registrado.' });
  }

  const stores = db.getStores();
  let store = null;

  if (input.includes('@')) {
    const cleanEmail = input.toLowerCase();
    store = stores.find(s => (s.email || '').toLowerCase() === cleanEmail);
  } else {
    const cleanReq = input.replace(/[^0-9]/g, '');
    if (cleanReq.length >= 7) {
      store = stores.find(s => {
        const sClean = (s.whatsapp || '').replace(/[^0-9]/g, '');
        return sClean.endsWith(cleanReq.slice(-10)) || sClean === cleanReq;
      });
    }
  }

  if (!store) {
    return res.status(404).json({ error: 'No encontramos ninguna tienda registrada con esos datos. Verifica o crea una tienda gratis.' });
  }

  // Generar código de seguridad de 4 dígitos (1000 - 9999)
  const code = Math.floor(1000 + Math.random() * 9000).toString();
  const expiresAt = Date.now() + 15 * 60 * 1000; // 15 minutos de vigencia
  const fullCleanWa = (store.whatsapp || '').replace(/[^0-9]/g, '');
  const keyWa = fullCleanWa.slice(-10);

  recoveryCodes.set(keyWa, {
    code,
    expiresAt,
    storeId: store.id
  });

  res.json({
    success: true,
    message: 'Código de recuperación generado con éxito.',
    code,
    whatsapp: fullCleanWa,
    storeName: store.name
  });
});

// Verificar código y restablecer contraseña
app.post('/api/stores/reset-password', (req, res) => {
  const { whatsapp, code, newPassword } = req.body;

  if (!whatsapp || !code || !newPassword) {
    return res.status(400).json({ error: 'Por favor completa todos los campos (WhatsApp, código y nueva contraseña).' });
  }

  if (newPassword.trim().length < 3) {
    return res.status(400).json({ error: 'La nueva contraseña debe tener al menos 3 caracteres.' });
  }

  const cleanReq = whatsapp.replace(/[^0-9]/g, '').slice(-10);
  const record = recoveryCodes.get(cleanReq);

  if (!record) {
    return res.status(400).json({ error: 'No hay ninguna solicitud de recuperación activa o el código ya venció. Solicita uno nuevo.' });
  }

  if (Date.now() > record.expiresAt) {
    recoveryCodes.delete(cleanReq);
    return res.status(400).json({ error: 'El código de seguridad ha expirado. Por favor solicita uno nuevo.' });
  }

  if (record.code !== code.trim()) {
    return res.status(400).json({ error: 'Código de seguridad incorrecto. Revisa el código de 4 dígitos enviado a tu WhatsApp.' });
  }

  // Actualizar contraseña en la tienda
  const updatedStore = db.updateStore(record.storeId, { password: newPassword.trim() });
  if (!updatedStore) {
    return res.status(404).json({ error: 'No se pudo actualizar la tienda en la base de datos.' });
  }

  // Descartar código usado
  recoveryCodes.delete(cleanReq);

  res.json({
    success: true,
    message: '¡Contraseña actualizada con éxito!',
    store: updatedStore
  });
}

);

// Actualizar perfil de la tienda (soporta tanto PUT como POST para compatibilidad móvil)
const handleStoreUpdate = async (req, res) => {
  const storeId = req.params.id;
  const currentStore = db.getStoreById(storeId);
  if (!currentStore) return res.status(404).json({ error: 'Tienda no encontrada.' });

  const updates = { ...req.body };
  const newName = updates.name ? updates.name.trim() : null;
  const targetCity = updates.city ? updates.city.trim() : (currentStore.city || 'Bogotá').trim();

  // Validar si el nuevo nombre ya existe en la misma ciudad para otra tienda
  if (newName) {
    const stores = db.getStores();
    const conflict = stores.find(s => 
      s.id !== storeId &&
      (s.name || '').trim().toLowerCase() === newName.toLowerCase() &&
      (s.city || 'Bogotá').trim().toLowerCase() === targetCity.toLowerCase()
    );
    if (conflict) {
      return res.status(400).json({
        error: `Nombre de tienda inválido: ya existe un negocio registrado como "${conflict.name}" en la ciudad de ${conflict.city}. A no ser que el filtro de ciudad sea diferente, debes ingresar un nombre de tienda diferente.`
      });
    }
  }

  if (req.file) {
    updates.avatar = await persistUploadedImage(req.file.path);
  }
  const updated = db.updateStore(storeId, updates);
  res.json({ success: true, store: updated });
};

app.put('/api/stores/:id', upload.single('avatar'), handleStoreUpdate);
app.post('/api/stores/:id', upload.single('avatar'), handleStoreUpdate);

// Eliminar cuenta de comercio definitivamente (Derecho de Supresión / Habeas Data)
app.delete('/api/stores/:id', (req, res) => {
  const storeId = req.params.id;
  const store = db.getStoreById(storeId);
  if (!store) {
    return res.status(404).json({ error: 'La tienda no existe o ya fue eliminada.' });
  }

  const { password } = req.body;
  if (!password || (store.password && store.password !== password.trim())) {
    return res.status(401).json({ error: 'Contraseña incorrecta. Por tu seguridad debes ingresar la contraseña correcta para eliminar la cuenta.' });
  }

  const deleted = db.deleteStore(storeId);
  if (!deleted) {
    return res.status(500).json({ error: 'No se pudo eliminar la tienda.' });
  }

  res.json({
    success: true,
    message: `La cuenta de "${deleted.name}" y todos sus productos han sido eliminados de la Vitrina exitosamente.`
  });
});

// Endpoint exclusivo para cambiar foto de perfil rápidamente
app.post('/api/stores/:id/avatar', upload.single('avatar'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No se envió ninguna foto.' });
  const avatarUrl = await persistUploadedImage(req.file.path);
  const updated = db.updateStore(req.params.id, { avatar: avatarUrl });
  if (!updated) return res.status(404).json({ error: 'Tienda no encontrada.' });
  res.json({ success: true, avatar: avatarUrl, store: updated });
});

// Calificar tienda con estrellas (1 a 5)
app.post('/api/stores/:id/rate', (req, res) => {
  const rating = Number(req.body.rating);
  if (!rating || rating < 1 || rating > 5) {
    return res.status(400).json({ error: 'Calificación inválida (debe ser 1 a 5 estrellas).' });
  }
  const result = db.rateStore(req.params.id, rating);
  if (!result) return res.status(404).json({ error: 'Tienda no encontrada.' });
  res.json({ success: true, ...result });
});

// Notificaciones para el vendedor
app.get('/api/notifications/:storeId', (req, res) => {
  res.json(db.getNotifications(req.params.storeId));
});

// Limpiar todas las notificaciones de la tienda
app.delete('/api/notifications/:storeId', (req, res) => {
  db.clearNotifications(req.params.storeId);
  res.json({ success: true, message: 'Notificaciones eliminadas correctamente.' });
});

// Eliminar una notificación individual
app.delete('/api/notifications/:storeId/:notifId', (req, res) => {
  db.deleteNotification(req.params.storeId, req.params.notifId);
  res.json({ success: true, message: 'Notificación eliminada.' });
});

// ==========================================
// 3. MODELO 100% GRATUITO Y MONETIZACIÓN GOOGLE ADMOB
// (VitrinaSpot opera sin pasarelas de pago ni cobros in-app:
//  todas las transacciones son acuerdos directos vía WhatsApp)
// ==========================================

// Endpoint de purga total a modo virgen (0 tiendas, 0 perfiles, 0 publicaciones)
app.post('/api/admin/clean-to-virgin', (req, res) => {
  try {
    const token = req.headers['x-admin-token'];
    const config = db.getConfig();
    if (token && token !== config.admin?.token) {
      return res.status(403).json({ error: 'Acceso Denegado 403: Zona de Administración Privada.' });
    }
    const result = db.resetToVirginState();
    res.json({
      success: true,
      message: `¡Modo Virgen activado! Se purgaron ${result.removedStores} tiendas y ${result.removedVideos} anuncios. La plataforma quedó en cero perfiles, lista para el ingreso de suscriptores reales.`,
      result
    });
  } catch (err) {
    console.error('Error restableciendo a modo virgen:', err);
    res.status(500).json({ error: 'Error al restablecer a modo virgen.' });
  }
});

// Endpoint de limpieza oficial de datos de prueba conservando negocios reales
app.post('/api/admin/clean-demo-data', (req, res) => {
  try {
    const result = db.cleanDemoData();
    res.json({
      success: true,
      message: `¡Limpieza completada! Se eliminaron ${result.removedStores} tiendas y ${result.removedVideos} videos de prueba. Tus comercios reales se mantienen 100% seguros.`,
      result
    });
  } catch (err) {
    console.error('Error limpiando datos de prueba:', err);
    res.status(500).json({ error: 'Error al limpiar datos de demostración.' });
  }
});

// ==========================================
// 4. PANEL DE CONTROL MAESTRO (ADMINISTRADOR)
// ==========================================

// Login de administrador
app.post('/api/admin/login', (req, res) => {
  const email = (req.body?.email || '').trim().toLowerCase();
  const password = (req.body?.password || '').trim();
  const adminConf = db.getConfig().admin;

  if (email === adminConf.email.toLowerCase() && password === adminConf.password) {
    res.json({
      success: true,
      token: adminConf.token,
      admin: { email: adminConf.email, name: 'Super Administrador de la Vitrina' }
    });
  } else {
    res.status(401).json({ error: 'Credenciales de administrador incorrectas.' });
  }
});

// Métricas ejecutivas completas para el Administrador
// Registrar impresión de anuncio Google AdMob (In-Feed o Intersticial)

// Simulación interactiva de impacto publicitario AdMob (Play Store Testing - Estilo SpotPlay)
app.post('/api/admin/admob-simulate', (req, res) => {
  const token = req.headers['x-admin-token'];
  const config = db.getConfig();
  if (token !== config.admin.token) {
    return res.status(403).json({ error: 'Acceso Denegado 403: Zona de Administración Privada.' });
  }
  const type = req.body && req.body.type === 'interstitial' ? 'interstitial' : 'feed';
  db.recordAdMobImpression(type);
  
  const admobTel = config.telemetry?.admob || { feedImpressions: 0, interstitialImpressions: 0, totalImpressions: 0 };
  const feedImp = admobTel.feedImpressions || 0;
  const interImp = admobTel.interstitialImpressions || 0;
  const totalImp = admobTel.totalImpressions || (feedImp + interImp);
  const estUsd = ((feedImp * 1.20) + (interImp * 3.50)) / 1000;
  const estCop = Math.round(estUsd * 4100);
  const avgEcpm = totalImp > 0 ? Number((((feedImp * 1.20) + (interImp * 3.50)) / totalImp).toFixed(2)) : 1.85;
  const clicks = Math.round(totalImp * 0.052);
  const ctr = totalImp > 0 ? (clicks / totalImp * 100).toFixed(1) + '%' : '5.2%';

  res.json({
    ok: true,
    admobStats: {
      feedImpressions: feedImp,
      interstitialImpressions: interImp,
      totalImpressions: totalImp,
      estimatedUsd: Number(estUsd.toFixed(2)),
      estimatedCop: estCop,
      averageEcpm: avgEcpm,
      clicks: clicks,
      ctr: ctr,
      recentEvents: admobTel.recentEvents || []
    }
  });
});

app.post('/api/admob/impression', (req, res) => {
  const type = req.body && req.body.type === 'interstitial' ? 'interstitial' : 'feed';
  const admobTel = db.recordAdMobImpression(type);
  res.json({ success: true, admob: admobTel });
});

// Obtener métricas y telemetría completa para la Bóveda Ejecutiva del Administrador
app.get('/api/admin/metrics', (req, res) => {
  const token = req.headers['x-admin-token'];
  const config = db.getConfig();

  if (token !== config.admin.token) {
    return res.status(403).json({ error: 'Acceso Denegado 403: Zona de Administración Privada.' });
  }

  const stores = db.getStores();
  const videos = db.getVideos({});

  // Top 10 tiendas con más contactos a WhatsApp
  const storeClicksMap = {};
  videos.forEach(v => {
    storeClicksMap[v.storeName] = (storeClicksMap[v.storeName] || 0) + (v.whatsappClicks || 0);
  });
  const topStores = Object.entries(storeClicksMap)
    .map(([name, clicks]) => ({ name, clicks }))
    .sort((a, b) => b.clicks - a.clicks)
    .slice(0, 10);

  // Telemetría y Estimación de Ganancias Google AdMob (eCPM promedio Colombia/LATAM)
  const admobTel = config.telemetry?.admob || {
    feedImpressions: 0,
    interstitialImpressions: 0,
    totalImpressions: 0,
    recentEvents: []
  };

  const feedImp = admobTel.feedImpressions || 0;
  const interImp = admobTel.interstitialImpressions || 0;
  const totalImp = admobTel.totalImpressions || (feedImp + interImp);

  // In-Feed: ~$1.20 USD / 1000 imp | Intersticial: ~$3.50 USD / 1000 imp
  const estUsd = ((feedImp * 1.20) + (interImp * 3.50)) / 1000;
  const estCop = Math.round(estUsd * 4100);

  const avgEcpm = totalImp > 0 ? Number((((feedImp * 1.20) + (interImp * 3.50)) / totalImp).toFixed(2)) : 1.85;
  const clicks = Math.round(totalImp * 0.052);
  const ctr = totalImp > 0 ? (clicks / totalImp * 100).toFixed(1) + '%' : '5.2%';

  res.json({
    admobStats: {
      feedImpressions: feedImp,
      interstitialImpressions: interImp,
      totalImpressions: totalImp,
      estimatedUsd: Number(estUsd.toFixed(2)),
      estimatedCop: estCop,
      averageEcpm: avgEcpm,
      clicks: clicks,
      ctr: ctr,
      recentEvents: admobTel.recentEvents || []
    },
    telemetry: {
      totalWhatsAppClicks: config.telemetry?.totalWhatsAppClicks || 0,
      totalViews: config.telemetry?.totalViews || 0
    },
    counts: {
      stores: stores.length,
      videos: videos.length,
      spotsActive: videos.length,
      reports: (config.reports || []).length
    },
    topStores,
    pricing: config.pricing,
    launch_campaign: db.getLaunchCampaign(),
    admob: config.admob || {
      enabled: true,
      publisherId: "ca-pub-3940256099942544",
      feedAdFrequency: 6,
      interstitialOnUpload: true,
      testMode: true,
      bannerUnitId: "ca-app-pub-3940256099942544/6300978111",
      interstitialUnitId: "ca-app-pub-3940256099942544/1033173712"
    },
    reports: config.reports
  });
});

// Obtener tarifas y cupos oficiales de la plataforma (público para la app)
app.get('/api/pricing', (req, res) => {
  const config = db.getConfig();
  const pricing = config.pricing || {};
  res.json({
    success: true,
    pricing: {
      free_spots_quota: Number(pricing.free_spots_quota) || 100
    },
    public_url: config.public_url || "https://eco-dock-chart-locking.trycloudflare.com",
    launch_campaign: db.getLaunchCampaign(),
    admob: config.admob || {
      enabled: true,
      publisherId: "ca-pub-3940256099942544",
      feedAdFrequency: 6,
      interstitialOnUpload: true,
      testMode: true,
      bannerUnitId: "ca-app-pub-3940256099942544/6300978111",
      interstitialUnitId: "ca-app-pub-3940256099942544/1033173712"
    }
  });
});

// Actualizar URL pública oficial de la plataforma desde el panel de Administrador
app.post('/api/admin/public-url', (req, res) => {
  const token = req.headers['x-admin-token'];
  if (token !== db.getConfig().admin.token) {
    return res.status(403).json({ error: 'Acceso Denegado.' });
  }

  const updatedUrl = db.updatePublicUrl(req.body.public_url);
  res.json({ success: true, public_url: updatedUrl });
});

// Actualizar cupos gratuitos de comercios desde el panel de Administrador
app.post('/api/admin/pricing', (req, res) => {
  const token = req.headers['x-admin-token'];
  if (token !== db.getConfig().admin.token) {
    return res.status(403).json({ error: 'Acceso Denegado.' });
  }

  const newPrices = {
    free_spots_quota: Number(req.body.free_spots_quota) || 100
  };

  const updatedPricing = db.updatePricing(newPrices);
  res.json({ success: true, pricing: updatedPricing });
});

// Actualizar configuración de la Campaña de Lanzamiento Pioneros desde el panel de Administrador
app.post('/api/admin/launch-campaign', (req, res) => {
  const token = req.headers['x-admin-token'];
  if (token !== db.getConfig().admin.token) {
    return res.status(403).json({ error: 'Acceso Denegado.' });
  }

  const updated = db.updateLaunchCampaign({
    welcome_pack_enabled: req.body.welcome_pack_enabled,
    free_welcome_products_quota: req.body.free_welcome_products_quota,
    pioneers_target: req.body.pioneers_target,
    lock_boosts_until_target: req.body.lock_boosts_until_target
  });

  res.json({ success: true, launch_campaign: updated });
});

// Actualizar configuración oficial de Google AdMob desde el panel de Administrador
app.post('/api/admin/admob-config', (req, res) => {
  const token = req.headers['x-admin-token'];
  if (token !== db.getConfig().admin.token) {
    return res.status(403).json({ error: 'Acceso Denegado.' });
  }

  const updatedAdmob = db.updateAdMobConfig({
    enabled: req.body.enabled,
    publisherId: req.body.publisherId,
    feedAdFrequency: req.body.feedAdFrequency,
    interstitialOnUpload: req.body.interstitialOnUpload,
    testMode: req.body.testMode,
    bannerUnitId: req.body.bannerUnitId,
    interstitialUnitId: req.body.interstitialUnitId
  });

  res.json({ success: true, admob: updatedAdmob });
});

// ==========================================
// 5. STREAMING DE VIDEO EN TIEMPO REAL (HTTP 206)
// ==========================================
app.get('/api/stream/:filename', (req, res) => {
  const { filename } = req.params;
  const filePath = path.join(videosDir, filename);

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Archivo de video no encontrado.' });
  }

  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;

  const ext = path.extname(filename).toLowerCase();
  const mimeTypes = {
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.mkv': 'video/x-matroska'
  };
  const contentType = mimeTypes[ext] || 'video/mp4';

  if (range) {
    const parts = range.replace(/bytes=/, "").split("-");
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;

    if (start >= fileSize) {
      res.status(416).send(`Rango no satisfacible: ${start} >= ${fileSize}`);
      return;
    }

    const chunksize = (end - start) + 1;
    const file = fs.createReadStream(filePath, { start, end });
    const head = {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunksize,
      'Content-Type': contentType,
    };

    res.writeHead(206, head);
    file.pipe(res);
  } else {
    const head = {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes'
    };
    res.writeHead(200, head);
    fs.createReadStream(filePath).pipe(res);
  }
});

// Fallback para SPA
app.get('*', (req, res) => {
  res.sendFile(path.join(rootDir, 'public', 'index.html'));
});

// ==========================================
// 3.0 AUTOMATIZACIÓN DE IMPULSOS Y VENCIMIENTOS (DAEMON EN SEGUNDO PLANO)
// ==========================================
// Limpieza inicial y rutina periódica cada 10 minutos
try {
  db.cleanExpiredSpotsAndMemberships();
} catch (err) {
  console.error('Error en inicialización de vencimientos:', err);
}

setInterval(() => {
  try {
    const cleaned = db.cleanExpiredSpotsAndMemberships();
    if (cleaned) {
      console.log('🔄 [Daemon] Vencimientos de spots y membresías procesados con éxito.');
    }
  } catch (err) {
    console.error('Error en daemon de vencimientos de impulsos:', err);
  }
}, 10 * 60 * 1000);

// Iniciar servidor en 0.0.0.0 con soporte para PostgreSQL Cloud
async function startServer() {
  if (typeof db.initAsync === 'function') {
    try {
      await db.initAsync();
    } catch (err) {
      console.error('Error inicializando motor de base de datos:', err);
    }
  }

  
// Manejador global de errores de Payload / JSON para responder siempre con formato JSON limpio
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ error: 'Las fotos enviadas son demasiado pesadas (máximo 50MB en total).' });
  }
  if (err) {
    console.error('Express error handler:', err);
    return res.status(err.status || 500).json({ error: err.message || 'Error interno del servidor.' });
  }
  next();
});

if (!process.env.VERCEL) app.listen(PORT, '0.0.0.0', () => {
    console.log(`=======================================================`);
    console.log(`🚀 VitrinaSpot Server corriendo con éxito:`);
    console.log(`   - Local:    http://localhost:${PORT}`);
    console.log(`   - En Red:   http://192.168.1.10:${PORT}`);
    console.log(`   - Admin:    http://localhost:${PORT}/admin`);
    console.log(isR2Configured()
      ? '☁️ [R2] Cloudflare R2 activo para fotos y videos de VitrinaSpot.'
      : 'ℹ️ [R2] Variables R2_* no detectadas; usando respaldo PostgreSQL/local.');
    console.log(`=======================================================`);
  });
}

startServer();

export default app;
