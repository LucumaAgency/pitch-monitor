/**
 * 🔥 BACKEND - Servidor Pitch Monitor
 * Express + ytdl-core para streaming de YouTube
 */

const express = require('express');
const cors = require('cors');
const ytdl = require('@distube/ytdl-core');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
// Intentar cargar logger, si falla usar console
let logger;
try {
    logger = require('./logger');
} catch (err) {
    console.log('Logger not available, using console');
    logger = {
        info: console.log,
        error: console.error,
        warning: console.warn,
        debug: console.log,
        getLogs: () => 'Logs not available',
        clearLogs: () => false
    };
}

const app = express();
const PORT = process.env.PORT || 3000;
const isDevelopment = process.env.NODE_ENV !== 'production';

// ==========================================
// 📝 LOGGING INICIAL
// ==========================================
logger.info('╔════════════════════════════════════════╗');
logger.info('║     🎵 PITCH MONITOR SERVER 🎵        ║');
logger.info('╠════════════════════════════════════════╣');
logger.info(`║ Node Version: ${process.version.padEnd(25)}║`);
logger.info(`║ Environment:  ${(process.env.NODE_ENV || 'development').padEnd(25)}║`);
logger.info(`║ Port:         ${String(PORT).padEnd(25)}║`);
logger.info('╚════════════════════════════════════════╝');

// ==========================================
// ⚙️ CONFIGURACIÓN MIDDLEWARE
// ==========================================
app.set('trust proxy', true);

app.use(cors({
    origin: isDevelopment ? '*' : process.env.FRONTEND_URL || '*',
    methods: ['GET', 'POST', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Range', 'x-key', 'x-delete-token'],
    exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length'],
    credentials: true
}));

app.use(express.json({ limit: '5mb' }));

// Logging de requests
app.use((req, res, next) => {
    if (!req.path.startsWith('/static')) {
        logger.info(`${req.method} ${req.path} - IP: ${req.ip}`);
    }
    next();
});

// ==========================================
// 📁 SERVIR FRONTEND
// ==========================================
// Servir archivos estáticos del frontend (carpeta construida por build.js/setup-frontend.js)
const staticPath = path.join(__dirname, 'frontend');
logger.info(`📁 Sirviendo archivos estáticos desde: ${staticPath}`);
app.use(express.static(staticPath, {
    // El HTML siempre se revalida; el JS va versionado (?v=hash) desde build.js
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    }
}));

// Log para debugging
app.use((req, res, next) => {
    if (req.path.endsWith('.js') || req.path.endsWith('.css')) {
        logger.info(`📄 Archivo solicitado: ${req.path}`);
    }
    next();
});

// ==========================================
// 🎵 API: YOUTUBE AUDIO
// ==========================================
app.get('/api/youtube-audio/:videoId', async (req, res) => {
    try {
        const { videoId } = req.params;
        const url = `https://www.youtube.com/watch?v=${videoId}`;
        
        if (!ytdl.validateURL(url)) {
            return res.status(400).json({ 
                error: 'URL de YouTube inválida',
                videoId 
            });
        }
        
        logger.info(`📺 Obteniendo info del video: ${videoId}`);
        
        const info = await ytdl.getInfo(url);
        const audioFormats = ytdl.filterFormats(info.formats, 'audioonly');
        
        if (audioFormats.length === 0) {
            return res.status(404).json({ 
                error: 'No se encontraron formatos de audio' 
            });
        }
        
        const format = audioFormats[0];
        
        res.json({
            title: info.videoDetails.title,
            duration: info.videoDetails.lengthSeconds,
            audioUrl: format.url,
            quality: format.audioQuality,
            format: format.container,
            thumbnail: info.videoDetails.thumbnails[0]?.url
        });
        
    } catch (error) {
        logger.error(`❌ Error al procesar video: ${error.message}`);
        res.status(500).json({ 
            error: 'Error al procesar el video',
            details: isDevelopment ? error.message : undefined
        });
    }
});

// ==========================================
// 🎵 API: YOUTUBE STREAM
// ==========================================
app.get('/api/youtube-stream/:videoId', (req, res) => {
    try {
        const { videoId } = req.params;
        const url = `https://www.youtube.com/watch?v=${videoId}`;
        
        if (!ytdl.validateURL(url)) {
            return res.status(400).json({ 
                error: 'URL de YouTube inválida' 
            });
        }
        
        // Headers para streaming
        res.setHeader('Content-Type', 'audio/webm');
        res.setHeader('Transfer-Encoding', 'chunked');
        res.setHeader('Cache-Control', 'no-cache');
        
        logger.info(`🔊 Streaming audio para: ${videoId}`);
        
        const stream = ytdl(url, {
            filter: 'audioonly',
            quality: 'highestaudio',
            highWaterMark: 1024 * 1024 * 10 // 10MB buffer
        });
        
        stream.on('info', (info) => {
            logger.info(`📀 Streaming: ${info.videoDetails.title}`);
        });
        
        stream.on('error', (error) => {
            logger.error(`❌ Error en stream: ${error.message}`);
            if (!res.headersSent) {
                res.status(500).json({ 
                    error: 'Error al transmitir audio' 
                });
            }
        });
        
        stream.pipe(res);
        
    } catch (error) {
        logger.error(`❌ Error al transmitir: ${error.message}`);
        res.status(500).json({ 
            error: 'Error al transmitir audio' 
        });
    }
});

// ==========================================
// 🎙️ API: SESIONES (grabación para análisis posterior)
// ==========================================
// Escritura pública (la hace el navegador al terminar de cantar).
// Lectura protegida con SESSIONS_KEY (header x-key o ?key=).
const SESSIONS_DIR = process.env.SESSIONS_DIR || path.join(__dirname, 'data', 'sessions');
const SESSIONS_MAX_FILES = 3000;
const SESSIONS_KEY = process.env.SESSIONS_KEY || '';
try { fs.mkdirSync(SESSIONS_DIR, { recursive: true }); } catch (e) { logger.error(`No se pudo crear ${SESSIONS_DIR}: ${e.message}`); }

const postHits = new Map(); // límite simple por IP: 60 sesiones por hora
function rateLimited(ip) {
    const now = Date.now();
    const arr = (postHits.get(ip) || []).filter(t => now - t < 3600000);
    arr.push(now);
    postHits.set(ip, arr);
    return arr.length > 60;
}

function isNumOrNull(v) { return v === null || (typeof v === 'number' && Number.isFinite(v)); }

function validateSession(b) {
    if (!b || typeof b !== 'object' || !b.frames || typeof b.frames !== 'object') return 'sin frames';
    const f = b.frames;
    const keys = ['t', 'st', 'mic', 'song', 'rms'];
    for (const k of keys) if (!Array.isArray(f[k])) return `frames.${k} no es arreglo`;
    const n = f.t.length;
    if (n < 20 || n > 40000) return 'cantidad de frames fuera de rango';
    for (const k of keys) {
        if (f[k].length !== n) return `frames.${k} con largo distinto`;
        if (!f[k].every(isNumOrNull)) return `frames.${k} con valores inválidos`;
    }
    const sampleMs = Number(b.sampleMs);
    if (!(sampleMs >= 10 && sampleMs <= 1000)) return 'sampleMs inválido';
    return null;
}

function sessionMeta(b, id) {
    const f = b.frames;
    const voiced = f.mic.filter(v => v !== null).length;
    const both = f.mic.filter((v, i) => v !== null && f.song[i] !== null).length;
    return {
        id,
        startedAt: b.startedAt || null,
        endedAt: b.endedAt || null,
        endReason: b.endReason || null,
        song: b.song || null,
        frames: f.t.length,
        durationS: Math.round((f.t[f.t.length - 1] || 0) / 1000),
        voicedS: Math.round(voiced * b.sampleMs / 1000),
        withSongS: Math.round(both * b.sampleMs / 1000)
    };
}

function safeEqual(given, expected) {
    if (!expected) return false;
    const a = Buffer.from(String(given || '')), b = Buffer.from(String(expected));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function requireKey(req, res, next) {
    if (!SESSIONS_KEY) return res.status(503).json({ error: 'Lectura deshabilitada: falta SESSIONS_KEY en el servidor' });
    if (!safeEqual(req.get('x-key') || req.query.key, SESSIONS_KEY)) return res.status(401).json({ error: 'Clave inválida' });
    next();
}

function listSessionFiles() {
    return fs.readdirSync(SESSIONS_DIR).filter(n => n.endsWith('.json')).sort(); // id empieza con fecha → orden cronológico
}

const ID_RE = /^\d{8}-\d{6}-[a-f0-9]{6}$/;

app.post('/api/sessions', (req, res) => {
    try {
        if (rateLimited(req.ip)) return res.status(429).json({ error: 'Demasiadas sesiones, intenta más tarde' });
        const err = validateSession(req.body);
        if (err) return res.status(400).json({ error: err });
        if (listSessionFiles().length >= SESSIONS_MAX_FILES) return res.status(507).json({ error: 'Almacenamiento lleno' });

        const d = new Date();
        const stamp = d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
        const id = `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
        const b = req.body;
        const deleteToken = crypto.randomBytes(16).toString('hex');
        const doc = {
            id,
            deleteToken,
            receivedAt: d.toISOString(),
            v: b.v || 1,
            clientId: typeof b.clientId === 'string' ? b.clientId.slice(0, 40) : null,
            startedAt: typeof b.startedAt === 'string' ? b.startedAt.slice(0, 40) : null,
            endedAt: typeof b.endedAt === 'string' ? b.endedAt.slice(0, 40) : null,
            endReason: typeof b.endReason === 'string' ? b.endReason.slice(0, 30) : null,
            song: typeof b.song === 'string' ? b.song.slice(0, 200) : null,
            karaoke: typeof b.karaoke === 'string' ? b.karaoke.slice(0, 200) : null,
            karaokeOffset: Number.isFinite(b.karaokeOffset) ? b.karaokeOffset : null,
            sampleMs: Number(b.sampleMs),
            userAgent: typeof b.userAgent === 'string' ? b.userAgent.slice(0, 300) : null,
            frames: b.frames
        };
        doc.meta = sessionMeta(doc, id);
        fs.writeFileSync(path.join(SESSIONS_DIR, `${id}.json`), JSON.stringify(doc));
        logger.info(`🎙️ Sesión guardada ${id} (${doc.meta.voicedS}s con voz, canción: ${doc.song || '-'})`);
        res.json({ ok: true, id, deleteToken, meta: doc.meta });
    } catch (e) {
        logger.error(`Error guardando sesión: ${e.message}`);
        res.status(500).json({ error: 'No se pudo guardar' });
    }
});

app.get('/api/sessions', requireKey, (req, res) => {
    const limit = Math.min(parseInt(req.query.limit) || 50, 500);
    const files = listSessionFiles().slice(-limit).reverse();
    const out = [];
    for (const n of files) {
        try { out.push(JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, n), 'utf8')).meta); } catch (e) { /* archivo dañado */ }
    }
    res.json(out);
});

app.get('/api/sessions/:id', requireKey, (req, res) => {
    let id = req.params.id;
    if (id === 'latest') {
        const files = listSessionFiles();
        if (!files.length) return res.status(404).json({ error: 'No hay sesiones' });
        id = files[files.length - 1].replace(/\.json$/, '');
    }
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'id inválido' });
    const p = path.join(SESSIONS_DIR, `${id}.json`);
    if (!fs.existsSync(p)) return res.status(404).json({ error: 'No existe' });
    res.type('application/json').send(fs.readFileSync(p, 'utf8'));
});

// Borrar: con el token que recibió el navegador al guardar, o con SESSIONS_KEY
app.delete('/api/sessions/:id', (req, res) => {
    const id = req.params.id;
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'id inválido' });
    const p = path.join(SESSIONS_DIR, `${id}.json`);
    if (!fs.existsSync(p)) return res.status(404).json({ error: 'No existe' });
    let doc;
    try { doc = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { doc = {}; }
    const ok = safeEqual(req.get('x-delete-token'), doc.deleteToken) || (SESSIONS_KEY && safeEqual(req.get('x-key'), SESSIONS_KEY));
    if (!ok) return res.status(403).json({ error: 'Sin permiso para borrar esta sesión' });
    fs.unlinkSync(p);
    logger.info(`🗑️ Sesión borrada ${id}`);
    res.json({ ok: true });
});

// ==========================================
// 📊 API: MONITORING & LOGS
// ==========================================
app.get('/api/health', (req, res) => {
    const health = {
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        memory: process.memoryUsage(),
        environment: process.env.NODE_ENV || 'development',
        version: '1.0.0'
    };
    
    logger.info('💚 Health check: OK');
    res.json(health);
});

app.get('/api/logs', (req, res) => {
    const lines = parseInt(req.query.lines) || 100;
    const type = req.query.type || 'all';
    const logs = logger.getLogs(lines, type);
    res.type('text/plain').send(logs);
});

app.get('/api/logs/clear', (req, res) => {
    const cleared = logger.clearLogs();
    res.json({ 
        success: cleared,
        message: cleared ? 'Logs limpiados' : 'Error al limpiar logs'
    });
});

// ==========================================
// 🚨 MANEJO DE ERRORES
// ==========================================
app.use((err, req, res, next) => {
    logger.error(`❌ Error no manejado: ${err.message}`);
    logger.error(err.stack);
    
    res.status(500).json({ 
        error: 'Error interno del servidor',
        details: isDevelopment ? err.message : undefined
    });
});

// SPA fallback - todas las rutas no-API van al index
app.get('*', (req, res) => {
    const indexPath = path.join(__dirname, 'frontend/index.html');
    logger.info(`📄 Sirviendo index.html desde: ${indexPath}`);
    res.sendFile(indexPath);
});

// ==========================================
// 🚀 INICIAR SERVIDOR
// ==========================================
process.on('uncaughtException', (err) => {
    logger.error(`💥 Excepción no capturada: ${err.message}`);
    logger.error(err.stack);
});

process.on('unhandledRejection', (reason, promise) => {
    logger.error(`💥 Promesa rechazada: ${reason}`);
});

const server = app.listen(PORT, '0.0.0.0', () => {
    logger.info('╔════════════════════════════════════════╗');
    logger.info('║        🚀 SERVIDOR ACTIVO 🚀          ║');
    logger.info('╠════════════════════════════════════════╣');
    logger.info(`║ URL Local:  http://localhost:${PORT}      ║`);
    logger.info(`║ Logs:       /api/logs                  ║`);
    logger.info(`║ Health:     /api/health                ║`);
    logger.info('╚════════════════════════════════════════╝');
});

server.on('error', (err) => {
    logger.error(`❌ Error al iniciar servidor: ${err.message}`);
    if (err.code === 'EADDRINUSE') {
        logger.error(`Puerto ${PORT} ya está en uso`);
    } else if (err.code === 'EACCES') {
        logger.error(`Sin permisos para puerto ${PORT}`);
    }
    process.exit(1);
});