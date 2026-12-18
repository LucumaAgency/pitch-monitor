#!/usr/bin/env node
/**
 * Analiza sesiones grabadas por Pitch Monitor.
 *
 * Uso:
 *   node tools/analizar-sesion.cjs                 → última sesión
 *   node tools/analizar-sesion.cjs <id>            → sesión concreta
 *   node tools/analizar-sesion.cjs archivo.json    → archivo local
 *   node tools/analizar-sesion.cjs --lista [N]     → lista de las últimas N sesiones
 *   node tools/analizar-sesion.cjs --historial [N] → métricas clave de las últimas N (progreso)
 *   Agrega --json para salida en JSON.
 *   --techo F4  → ignora lo que la pista tenga en F4 o más arriba (coros de otra voz, flauta...)
 *   --piso C3   → ignora lo que la pista tenga por debajo de C3 (ruido grave de la pista)
 *
 * Credenciales: ~/.pitchmonitor.env con
 *   PITCH_URL=https://pitchmonitor.pruebalucuma.site
 *   PITCH_KEY=<SESSIONS_KEY del servidor>
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const midi = f => 69 + 12 * Math.log2(f / 440);
const noteName = m => NOTES[((Math.round(m) % 12) + 12) % 12] + (Math.floor(Math.round(m) / 12) - 1);
const mmss = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN;
const median = a => { if (!a.length) return NaN; const b = [...a].sort((x, y) => x - y); const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
const pct = (a, p) => { if (!a.length) return NaN; const b = [...a].sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.floor(p / 100 * b.length))]; };
const std = a => { const m = mean(a); return Math.sqrt(mean(a.map(x => (x - m) ** 2))); };
const r = (x, d = 0) => Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : null;

function loadEnv() {
    const p = path.join(os.homedir(), '.pitchmonitor.env');
    const env = {};
    if (fs.existsSync(p)) for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
        const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
        if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
    return {
        url: process.env.PITCH_URL || env.PITCH_URL || 'https://pitchmonitor.pruebalucuma.site',
        key: process.env.PITCH_KEY || env.PITCH_KEY || ''
    };
}

async function api(pathname) {
    const { url, key } = loadEnv();
    if (!key) throw new Error('Falta PITCH_KEY en ~/.pitchmonitor.env');
    const res = await fetch(url + pathname, { headers: { 'x-key': key } });
    if (!res.ok) throw new Error(`${pathname} → HTTP ${res.status}: ${await res.text()}`);
    return res.json();
}

// Tramos continuos de índices donde pred(i) es verdadero
function runs(n, pred) {
    const out = []; let s = -1;
    for (let i = 0; i <= n; i++) {
        const ok = i < n && pred(i);
        if (ok && s < 0) s = i;
        if (!ok && s >= 0) { out.push([s, i]); s = -1; }
    }
    return out;
}

// "F4", "C#3", "Bb3" → número MIDI
function parseNote(txt) {
    const m = String(txt || '').trim().match(/^([A-Ga-g])([#b]?)(-?\d)$/);
    if (!m) throw new Error(`Nota no válida: "${txt}" (usa por ejemplo F4, C#3, Bb3)`);
    const base = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1].toUpperCase()];
    return base + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0) + (Number(m[3]) + 1) * 12;
}

function analyze(doc, opts = {}) {
    const f = doc.frames, n = f.t.length, dt = doc.sampleMs / 1000;
    const res = { id: doc.id, song: doc.song, karaoke: doc.karaoke || null, karaokeOffset: doc.karaokeOffset ?? null, startedAt: doc.startedAt, durationS: r(f.t[n - 1] / 1000), notas: [] };

    // Filtro de ruido: con volumen bajo el detector devuelve basura (≈70 Hz en el borde de la
    // banda o >1 kHz). Solo se cuenta como voz lo que tiene volumen y frecuencia plausibles.
    const RMS_MIN = 0.015, F_MIN = 75, F_MAX = 1000;
    const noisy = f.mic.filter((v, i) => v && !(f.rms[i] >= RMS_MIN && v > F_MIN && v < F_MAX)).length;
    const micM = f.mic.map((v, i) => v && f.rms[i] >= RMS_MIN && v > F_MIN && v < F_MAX ? midi(v) : null);
    if (noisy * dt >= 2) res.notas.push(`Se descartaron ${r(noisy * dt, 1)} s de lecturas de ruido del micrófono (volumen bajo o frecuencia imposible).`);
    let songM = f.song.map(v => v ? midi(v) : null);
    // Filtro de la pista: fuera de [piso, techo) no se compara (otra voz, instrumento, ruido)
    if (opts.techo != null || opts.piso != null) {
        let cut = 0;
        songM = songM.map(m => {
            if (m === null) return null;
            const nm = Math.round(m);
            if ((opts.techo != null && nm >= opts.techo) || (opts.piso != null && nm < opts.piso)) { cut++; return null; }
            return m;
        });
        res.filtro = { techo: opts.techo != null ? noteName(opts.techo) : null, piso: opts.piso != null ? noteName(opts.piso) : null, pistaIgnoradaS: r(cut * dt, 1) };
        res.notas.push(`Filtro de pista: ${[res.filtro.piso && 'desde ' + res.filtro.piso, res.filtro.techo && 'por debajo de ' + res.filtro.techo].filter(Boolean).join(' y ')}; se ignoraron ${res.filtro.pistaIgnoradaS} s de pista.`);
    }
    const voicedIdx = micM.map((v, i) => v !== null ? i : -1).filter(i => i >= 0);
    res.vozS = r(voicedIdx.length * dt, 1);
    if (voicedIdx.length < 20) { res.notas.push('Casi no hay voz detectada.'); return res; }

    // --- Rango ---
    const vm = voicedIdx.map(i => micM[i]);
    res.rango = { grave: noteName(pct(vm, 5)), centro: noteName(median(vm)), agudo: noteName(pct(vm, 95)),
        semitonos: r(pct(vm, 95) - pct(vm, 5), 1) };

    // --- Comparación con la canción ---
    const bothIdx = voicedIdx.filter(i => songM[i] !== null);
    res.conCancionS = r(bothIdx.length * dt, 1);
    const dev = new Array(n).fill(null); // desviación en cents, plegada a la octava más cercana
    if (bothIdx.length >= 40) {
        const octs = {};
        let rawNear = 0;
        for (const i of bothIdx) {
            const c = (micM[i] - songM[i]) * 100;
            const o = Math.round(c / 1200);
            octs[o] = (octs[o] || 0) + 1;
            if (Math.abs(c) < 10) rawNear++;
            dev[i] = c - o * 1200;
        }
        const d = bothIdx.map(i => dev[i]);
        const ad = d.map(Math.abs);
        const topOct = Object.entries(octs).sort((a, b) => b[1] - a[1])[0];
        res.afinacion = {
            dentro25: r(ad.filter(x => x <= 25).length / ad.length * 100),
            dentro50: r(ad.filter(x => x <= 50).length / ad.length * 100),
            dentro100: r(ad.filter(x => x <= 100).length / ad.length * 100),
            sesgoCents: r(median(d)),           // + = tiendes a ir alto, − = bajo
            errorMedianoCents: r(median(ad)),
            octavaHabitual: Number(topOct[0]),  // −1 = cantas una octava abajo de la canción
            pctEnOctavaHabitual: r(topOct[1] / bothIdx.length * 100)
        };
        if (rawNear / bothIdx.length > 0.6)
            res.notas.push('ALERTA: el micrófono coincide casi exacto con la canción la mayor parte del tiempo. Probablemente capta los parlantes: usar audífonos; las métricas de afinación no son confiables.');

        // --- Por nota objetivo ---
        const byNote = {};
        for (const i of bothIdx) {
            const k = Math.round(songM[i]);
            (byNote[k] = byNote[k] || []).push(dev[i]);
        }
        res.porNota = Object.entries(byNote).filter(([, a]) => a.length * dt >= 1)
            .map(([k, a]) => ({ nota: noteName(+k), seg: r(a.length * dt, 1), sesgo: r(median(a)), error: r(median(a.map(Math.abs))),
                dentro50: r(a.filter(x => Math.abs(x) <= 50).length / a.length * 100) }))
            .sort((a, b) => b.error - a.error);

        // --- Registro: grave vs agudo (mitades según la canción) ---
        const medSong = median(bothIdx.map(i => songM[i]));
        const lo = bothIdx.filter(i => songM[i] < medSong).map(i => dev[i]);
        const hi = bothIdx.filter(i => songM[i] >= medSong).map(i => dev[i]);
        res.registro = { corte: noteName(medSong),
            grave: { sesgo: r(median(lo)), error: r(median(lo.map(Math.abs))) },
            agudo: { sesgo: r(median(hi)), error: r(median(hi.map(Math.abs))) } };

        // --- Ataque: tiempo hasta entrar en ±50 cents cuando cambia la nota de la canción ---
        const songNotes = runs(n, i => songM[i] !== null).flatMap(([s, e]) => {
            const out = []; let a = s;
            for (let i = s + 1; i <= e; i++) {
                if (i === e || Math.abs(songM[i] - songM[a]) > 0.7) { if ((i - a) * dt >= 0.3) out.push([a, i]); a = i; }
            }
            return out;
        });
        const attacks = []; let missed = 0;
        for (const [s, e] of songNotes) {
            if (micM[s] === null && micM[s + 1] === null) continue; // no estabas cantando al entrar la nota
            let hit = -1;
            for (let i = s; i < e - 1; i++) if (dev[i] !== null && Math.abs(dev[i]) <= 50 && dev[i + 1] !== null && Math.abs(dev[i + 1]) <= 50) { hit = i; break; }
            if (hit < 0) missed++; else attacks.push((hit - s) * dt * 1000);
        }
        if (attacks.length + missed >= 5) res.ataque = { notasEvaluadas: attacks.length + missed, msMediano: r(median(attacks)),
            msP75: r(pct(attacks, 75)), pctNuncaLlega: r(missed / (attacks.length + missed) * 100) };

        // --- Pasajes más flojos (ventanas de 10 s de la canción) ---
        const win = {};
        for (const i of bothIdx) {
            if (f.st[i] === null) continue;
            const w = Math.floor(f.st[i] / 10);
            (win[w] = win[w] || []).push(Math.abs(dev[i]) <= 50 ? 1 : 0);
        }
        const wins = Object.entries(win).filter(([, a]) => a.length * dt >= 3)
            .map(([w, a]) => ({ desde: mmss(w * 10), hasta: mmss(w * 10 + 10), dentro50: r(mean(a) * 100), seg: r(a.length * dt, 1) }));
        res.pasajes = { peores: [...wins].sort((a, b) => a.dentro50 - b.dentro50).slice(0, 4),
            mejores: [...wins].sort((a, b) => b.dentro50 - a.dentro50).slice(0, 2) };
        if (wins.length >= 6) {
            const third = Math.floor(wins.length / 3);
            res.fatiga = { inicio: r(mean(wins.slice(0, third).map(w => w.dentro50))), final: r(mean(wins.slice(-third).map(w => w.dentro50))) };
        }
    } else {
        res.notas.push('Sin suficiente tiempo cantando junto con la canción: solo se analiza la voz.');
    }

    // --- Notas sostenidas: estabilidad, caída y vibrato (orientativo) ---
    const sustained = [];
    for (const [s, e] of runs(n, i => micM[i] !== null)) {
        let a = s;
        for (let i = s + 1; i <= e; i++) {
            if (i === e || Math.abs(micM[i] - micM[a]) > 1.5) { if ((i - a) * dt >= 0.8) sustained.push([a, i]); a = i; }
        }
    }
    if (sustained.length) {
        const jit = [], drift = [], vibRate = [], vibExt = [];
        for (const [s, e] of sustained) {
            const seg = micM.slice(s, e).map(m => m * 100);
            const L = seg.length, k = Math.max(2, Math.floor(L / 4));
            drift.push(mean(seg.slice(-k)) - mean(seg.slice(k, 2 * k))); // final vs. después del ataque
            const w = Math.max(3, Math.round(0.4 / dt)); // tendencia: media móvil de 0.4 s
            const resid = seg.map((v, i) => v - mean(seg.slice(Math.max(0, i - (w >> 1)), i + (w >> 1) + 1)));
            jit.push(std(resid));
            let zc = 0; for (let i = 1; i < L; i++) if ((resid[i - 1] < 0) !== (resid[i] < 0)) zc++;
            const rate = zc / 2 / (L * dt);
            if (rate >= 3.5 && rate <= 8 && std(resid) >= 15) { vibRate.push(rate); vibExt.push(std(resid) * Math.SQRT2); }
        }
        res.sostenidas = {
            cantidad: sustained.length,
            duracionMedianaS: r(median(sustained.map(([s, e]) => (e - s) * dt)), 1),
            inestabilidadCents: r(median(jit)),
            caidaMedianaCents: r(median(drift)), // − = la nota se cae al final
            pctQueSeCaen: r(drift.filter(x => x < -20).length / drift.length * 100),
            vibrato: vibRate.length ? { notasConVibrato: vibRate.length, hz: r(median(vibRate), 1), amplitudCents: r(median(vibExt)) } : null
        };
    }

    // --- Volumen ---
    const rmsV = voicedIdx.map(i => f.rms[i]).filter(x => x > 0);
    if (rmsV.length) res.volumen = { mediano: r(median(rmsV), 4), rangoDinamicoDb: r(20 * Math.log10(pct(rmsV, 90) / pct(rmsV, 10)), 1) };
    if (rmsV.length && median(rmsV) < 0.01) res.notas.push('Señal de micrófono débil: acercarse o subir la ganancia mejora la detección.');
    if (f.song.every(v => v === null)) res.notas.push('No se detectó canción en esta sesión.');
    return res;
}

function printReport(a) {
    const L = [];
    L.push(`Sesión ${a.id} · ${a.song || 'sin canción'} · ${a.startedAt || ''}`);
    if (a.karaoke) L.push(`Modo karaoke: sonó "${a.karaoke}" (desfase ${a.karaokeOffset} s); la nota de referencia es la pista de voz`);
    L.push(`Duración ${a.durationS}s · voz ${a.vozS}s · con canción ${a.conCancionS ?? 0}s`);
    if (a.rango) L.push(`Rango usado: ${a.rango.grave}–${a.rango.agudo} (centro ${a.rango.centro}, ${a.rango.semitonos} st)`);
    if (a.afinacion) {
        const x = a.afinacion;
        L.push(`Afinación: ${x.dentro25}% ±25c · ${x.dentro50}% ±50c · ${x.dentro100}% ±100c · sesgo ${x.sesgoCents}c · error mediano ${x.errorMedianoCents}c · octava ${x.octavaHabitual} (${x.pctEnOctavaHabitual}%)`);
        L.push(`Registro (corte ${a.registro.corte}): grave sesgo ${a.registro.grave.sesgo}c err ${a.registro.grave.error}c · agudo sesgo ${a.registro.agudo.sesgo}c err ${a.registro.agudo.error}c`);
        L.push('Notas con más error: ' + a.porNota.slice(0, 5).map(p => `${p.nota} (${p.error}c, sesgo ${p.sesgo}, ${p.seg}s)`).join(' · '));
        if (a.ataque) L.push(`Ataque: ${a.ataque.msMediano} ms mediano (p75 ${a.ataque.msP75}), ${a.ataque.pctNuncaLlega}% nunca llega · ${a.ataque.notasEvaluadas} notas`);
        L.push('Pasajes flojos: ' + a.pasajes.peores.map(p => `${p.desde}-${p.hasta} ${p.dentro50}%`).join(' · '));
        L.push('Pasajes buenos: ' + a.pasajes.mejores.map(p => `${p.desde}-${p.hasta} ${p.dentro50}%`).join(' · '));
        if (a.fatiga) L.push(`Primer tercio ${a.fatiga.inicio}% vs último tercio ${a.fatiga.final}% dentro de ±50c`);
    }
    if (a.sostenidas) {
        const s = a.sostenidas;
        L.push(`Notas sostenidas: ${s.cantidad} (mediana ${s.duracionMedianaS}s) · inestabilidad ${s.inestabilidadCents}c · caída ${s.caidaMedianaCents}c · ${s.pctQueSeCaen}% se caen`);
        L.push(s.vibrato ? `Vibrato (orientativo): ${s.vibrato.notasConVibrato} notas, ${s.vibrato.hz} Hz, ±${s.vibrato.amplitudCents}c` : 'Vibrato: no detectado');
    }
    if (a.volumen) L.push(`Volumen mediano ${a.volumen.mediano} · rango dinámico ${a.volumen.rangoDinamicoDb} dB`);
    for (const nn of a.notas) L.push('NOTA: ' + nn);
    console.log(L.join('\n'));
}

(async () => {
    const args = process.argv.slice(2);
    const asJson = args.includes('--json');
    const opts = {};
    const pos = [];
    try {
        for (let i = 0; i < args.length; i++) {
            const m = args[i].match(/^--(techo|piso)(?:=(.*))?$/);
            if (m) { opts[m[1]] = parseNote(m[2] !== undefined ? m[2] : args[++i]); continue; }
            if (!args[i].startsWith('--')) pos.push(args[i]);
        }
        if (args.includes('--lista')) {
            const list = await api(`/api/sessions?limit=${parseInt(pos[0]) || 20}`);
            if (asJson) return console.log(JSON.stringify(list, null, 2));
            for (const m of list) console.log(`${m.id}  ${String(m.voicedS).padStart(4)}s voz  ${String(m.withSongS).padStart(4)}s c/canción  ${m.song || '-'}`);
            return;
        }
        if (args.includes('--historial')) {
            const list = await api(`/api/sessions?limit=${parseInt(pos[0]) || 10}`);
            const rows = [];
            for (const m of list.reverse()) {
                const a = analyze(await api(`/api/sessions/${m.id}`), opts);
                rows.push({ id: a.id, song: a.song, voz: a.vozS, dentro50: a.afinacion?.dentro50 ?? null, sesgo: a.afinacion?.sesgoCents ?? null,
                    ataqueMs: a.ataque?.msMediano ?? null, caida: a.sostenidas?.caidaMedianaCents ?? null, rango: a.rango ? `${a.rango.grave}-${a.rango.agudo}` : null });
            }
            if (asJson) return console.log(JSON.stringify(rows, null, 2));
            for (const x of rows) console.log(`${x.id}  voz ${x.voz}s  ±50c ${x.dentro50 ?? '-'}%  sesgo ${x.sesgo ?? '-'}c  ataque ${x.ataqueMs ?? '-'}ms  caída ${x.caida ?? '-'}c  ${x.rango || ''}  ${x.song || ''}`);
            return;
        }
        let doc;
        if (pos[0] && fs.existsSync(pos[0])) doc = JSON.parse(fs.readFileSync(pos[0], 'utf8'));
        else doc = await api(`/api/sessions/${pos[0] || 'latest'}`);
        const a = analyze(doc, opts);
        if (asJson) console.log(JSON.stringify(a, null, 2)); else printReport(a);
    } catch (e) {
        console.error('Error:', e.message);
        process.exit(1);
    }
})();
