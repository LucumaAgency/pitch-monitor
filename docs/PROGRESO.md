# Pitch Monitor — Notas de desarrollo

Documento de contexto para retomar el proyecto en el futuro. Última actualización: 2026-12-03.

## Qué es
Web app para **detectar notas musicales**: capta tu voz por micrófono, detecta el pitch
en tiempo real y lo compara con la nota de una canción. Incluye además un modo juego
"Pitch Test" (tipo Guitar Hero) que ya existía.

- Repo: `github.com/LucumaAgency/pitch-monitor` (rama `main`)
- Deploy: **Plesk** con Node.js.
- Stack: frontend HTML + JS vanilla (Web Audio API, Canvas); backend Node + Express.

## Arquitectura (importante)
- **Servidor canónico: `server.cjs`** (es el `main` de package.json; el más robusto:
  logging, manejo de errores, handlers de uncaughtException). `npm start` y el
  *Application Startup File* de Plesk deben apuntar a **`server.cjs`**.
- Sirve archivos estáticos desde **`frontend/`**.
- **Pipeline de build:** la fuente real es **`frontend/src/`**. `build.js` copia
  `frontend/src/*` → `public/`, y `setup-frontend.js` copia `public/*` → `frontend/`.
  El `postinstall` corre ambos. **Siempre editar en `frontend/src/` y luego correr
  `npm run build`** (o `node build.js && node setup-frontend.js`). Si no, producción
  sirve una versión vieja (ese fue un bug real).
- Archivos clave del frontend: `frontend/src/index.html` (UI + estilos inline) y
  `frontend/src/app-final.js` (toda la lógica de audio/pitch/gráfico).
- **OJO (3-dic-2026): Plesk tiene como Startup File `server-production.js`**, no `server.cjs`.
  Por eso `server-production.js` ahora es solo `require('./server.cjs')`: no borrarlo.
- `build.js` versiona el script (`app-final.js?v=<hash>`) en index.html; el HTML sale con
  `Cache-Control: no-cache`. Antes el navegador mezclaba HTML nuevo con JS viejo en caché.
- Hay ~9 servidores de respaldo muertos (`server-minimal.js`, `server-simple.js`,
  `emergency-server.js`, etc.) — pendientes de limpiar, no se usan.

## Limitación de YouTube (no arreglable por código)
El backend tenía un proxy `ytdl-core` para extraer el audio de YouTube y analizarlo.
**YouTube bloquea la extracción** (ytdl devuelve 403 / "Could not extract functions");
ni el fork mantenido `@distube/ytdl-core` puede descifrar el stream actual. El audio del
iframe de YouTube tampoco se puede analizar (cross-origin). Por eso la comparación con
YouTube se abandonó. Migramos la dependencia a `@distube/ytdl-core` para que al menos
degrade con error limpio y no tumbe el proceso, pero **la fuente de "la canción" es un
archivo MP3 local**, no YouTube.

## Cómo funciona hoy
- **Tu nota (micrófono):** botón "Iniciar Micrófono" → getUserMedia → analiza pitch.
- **Nota de la canción:** input de archivo `#audioFile` → sube un MP3/WAV → se reproduce
  con `<audio controls>` y se analiza con Web Audio API (`setupAudioAnalysisFromFile`).
  Al cargar un MP3, el player de YouTube se oculta y se detiene.
- **YouTube** quedó plegado en un `<details>` como "solo verlo".

### Detección de pitch (`improvedAutocorrelate`)
Algoritmo probado tipo cwilso/PitchDetect: recorta silencio en bordes, calcula
autocorrelación hasta `maxLag`, **salta el pico de lag 0** (evita errores de octava),
busca el máximo dentro de la banda **70–1200 Hz** y refina con interpolación parabólica.
Verificado numéricamente: <0.1% de error en tonos puros y con armónicos, sin saltos de
octava, ~3.3 ms/frame. Umbral de ruido (RMS): **0.005 para el micrófono** (señal más
débil, sobre todo con autoGainControl off) y 0.01 para la canción.
En `startMicrophone` se hace `audioContext.resume()` (en móvil/iOS el contexto arranca
suspendido y si no, el micrófono no entrega audio → "Tu Nota" quedaba en `--`).

**Filtro de ruido (2026-12-03):** la primera sesión real mostró que en los silencios el
detector inventaba notas (~70 Hz en el borde de la banda y >1 kHz por la interpolación).
Ahora `improvedAutocorrelate` rechaza: máximos pegados al borde de la banda, claridad
(autocorrelación normalizada en el período) menor a `micMinClarity` 0.65 / `songMinClarity`
0.5, interpolación de más de ±1 muestra y frecuencias fuera de 70–1200 Hz. Prueba sintética:
falsos positivos con ruido 157/160 → 0/160, voces detectadas 72/72 en ambos.
El análisis (`tools/analizar-sesion.cjs`) además ignora lecturas con rms < 0.015.

### Gráfico de pitch en el tiempo (referencia: `siren.jpg`)
Canvas `#waveformCanvas` (720px de alto, fondo oscuro):
- Eje Y = notas en escala logarítmica, **rango FIJO C2–C6** (no se auto-escala; se probó
  auto-rango dinámico pero al usuario le molestaba que las líneas se movieran).
- Rejilla con **una línea y etiqueta por cada nota** (C, C#, D, …), con las C resaltadas.
- Eje X = tiempo (scrolling, buffer `historyMax = 250`).
- **Dos líneas:** 🔵 tu voz (`#33c1ff`) y 🔴 la canción (`#e0533d`); se cortan en silencios.
- Métodos: `drawPitchGraph`, `drawHistoryLine`, `freqToY`, `midiToName`, `pushHistory`.

## Deploy en Plesk
1. Git pull.
2. *Application Startup File* = `server.cjs`, *Application Root* = raíz del repo.
3. NPM Install (corre `postinstall` → build).
4. Restart App.
5. HTTPS obligatorio para el micrófono (getUserMedia).

## Historial de cambios (esta ronda de trabajo)
1. Fix deploy: sync frontend, unificar en `server.cjs`, migrar a `@distube/ytdl-core`,
   handler de error en el stream, podar dep vieja. (commit `632bef7`)
2. Añadir MP3 local como fuente de la canción. (commit `5f0ebc8`)
3. Reemplazar visualización por gráfico de pitch en el tiempo + arreglar detección
   (errores de octava). (commit `210c5fe`)
4. Fix "mi nota" (resume del AudioContext + bajar umbral) + ocultar YouTube con MP3.
   (commit `d3e67c7`)
5. (revertido) Auto-escalado del eje Y. (commit `5a4dcda`)
6. Rango fijo C2–C6 con todas las notas etiquetadas, canvas 720px. (commit `d9150c6`)

## Sesiones grabadas y análisis posterior (2026-12-03)
Objetivo: que Claude dé consejos de canto después de cada sesión.
- **Frontend** (`app-final.js`): panel "🎙️ Sesión" con botones **Comenzar / Detener / Guardar /
  Descartar** (`startSessionClicked`, `stopRecording`, `saveSessionClicked`, `discardSessionClicked`).
  Comenzar activa el micrófono si hace falta. Mientras graba guarda 20 muestras/s: `t` (ms), `st`
  (segundo de la canción o null), `mic` y `song` (Hz o null), `rms` del mic. Detener deja la sesión
  pendiente; también se detiene sola al parar el micrófono, terminar o cambiar la canción. Nada se
  sube sin pulsar Guardar (mínimo 2 s de voz). Aviso al cerrar la pestaña si hay algo sin guardar.
  **Mis sesiones**: lista en localStorage (`pitchmonitor.sessions`) con id + token de borrado de
  cada sesión guardada desde ese navegador; botones Copiar ID y Borrar.
- **Servidor** (`server.cjs`): `POST /api/sessions` (público, validado, 60/h por IP, máx. 3000
  archivos) guarda en `data/sessions/<id>.json` (`SESSIONS_DIR` para cambiarlo; `data/` está en
  .gitignore). Lectura con clave `SESSIONS_KEY` (header `x-key`): `GET /api/sessions?limit=N`,
  `GET /api/sessions/<id>` y `GET /api/sessions/latest`. Sin `SESSIONS_KEY` la lectura responde 503.
  `DELETE /api/sessions/<id>` con `x-delete-token` (el que devolvió el POST) o con `x-key`.
- **Análisis** (`tools/analizar-sesion.cjs`, lee `~/.pitchmonitor.env` con PITCH_URL y PITCH_KEY):
  afinación vs. canción (plegada a la octava; % dentro de ±25/50/100 cents, sesgo), error por nota
  y por registro, ataque (ms hasta entrar en ±50 c), pasajes flojos por ventanas de 10 s, fatiga,
  notas sostenidas (inestabilidad, caída, vibrato orientativo), alerta de fuga de parlantes.
  `--lista`, `--historial N` (progreso), `--json`.
- Limitaciones: la nota de la canción sale de un MP3 polifónico (ruidosa); con 20 muestras/s y
  ventana de 85 ms el vibrato es orientativo; sin audífonos el micrófono capta la canción.

## Feedback de canto (bitácora)
- 2026-12-08: 5 sesiones (Arctic Monkeys ×2, Amigos Invisibles, William Luna, Harry Styles),
  rango vocal, passaggio ~D4, repertorio y ejercicios → `docs/feedback-canto-2026-12-08.md`
  (también en Lucuma Proyectos, proyecto Pitch Monitor, doc "Feedback de canto (8-dic-2026)").

## Pendientes / ideas futuras
- Opción: escanear la canción una vez al cargarla para fijar el rango exacto de ESA
  canción (en vez del fijo C2–C6 genérico). Más trabajo y menos predecible en polifonía.
- Notas fuera de C2–C6 se "aplastan" contra el borde del gráfico.
- Limpiar los ~9 servidores de respaldo muertos.
- La detección sobre música polifónica sigue la melodía dominante, no es perfecta.
- (2026-12-09) `analizar-sesion.cjs`: opción para ignorar lo que la pista tenga por encima
  (o debajo) de una nota, p. ej. `--techo D4`, para canciones cuyos agudos son de un corista
  (caso "Do I Wanna Know?": el F#4 es el coro del baterista; sin filtrar daba 18% ±50c y
  sesgo −58c, filtrando <D4 da 20% y +20c). Hoy se hizo a mano con un script aparte.
- (2026-12-08) Ajuste de tono ± semitonos (pista + comparación) para cantar canciones bajadas
  (Sanz, William Luna, Falling…). Propuesto; el usuario dijo "todavía no".
