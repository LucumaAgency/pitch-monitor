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

## Letra al lado del gráfico (2026-12-14)
- Panel "📝 Letra" a la derecha del canvas (debajo en <900px). Clase `LyricsPanel` al final de
  `app-final.js`; `setSong(nombre, audio)` se llama desde `setupAudioAnalysisFromFile`.
- Se guarda en localStorage (`pitchmonitor.lyrics`), clave = nombre del archivo sin extensión en
  minúsculas: vale por navegador y por nombre exacto del MP3. Formato interno = LRC.
- Editar: pegar texto plano o LRC (`[mm:ss.xx] texto`). Sincronizar: arranca la pista desde 0 y se
  pulsa Espacio/Enter al empezar cada línea (Retroceso deshace; resta 0,15 s de reacción).
- Con tiempos: resalta la línea actual, auto-scroll, clic en una línea salta a ese punto.
  Líneas entre paréntesis = coros (cursiva rojiza).

## Filtro de pista y umbral del micrófono (2026-12-14)
- `analizar-sesion.cjs --techo F4` / `--piso C3` (también `--techo=F4`, vale en `--historial`): la pista
  fuera de [piso, techo) no se compara. Para coros de otra voz (Do I Wanna Know? `--techo D4`), flauta
  (Niñachay `--techo F4`) o ruido grave de pista (So Far Away `--piso C3`). El reporte lo indica en NOTA.
- Frontend: umbral RMS del micrófono 0.005 → 0.012. Con 0.005 el zumbido eléctrico de ~120 Hz (A#2/B2)
  se dibujaba en los silencios; cantando el RMS va de ~0.02 a 0.05. El análisis ya usaba 0.015.

## Feedback de canto (bitácora)
- 2026-12-08: 5 sesiones (Arctic Monkeys ×2, Amigos Invisibles, William Luna, Harry Styles),
  rango vocal, passaggio ~D4, repertorio y ejercicios → `docs/feedback-canto-2026-12-08.md`
  (también en Lucuma Proyectos, proyecto Pitch Monitor, doc "Feedback de canto (8-dic-2026)").
- 2026-12-11: 20261211-160349-28c1fc, No pensé que era amor (PSV), 77 s de voz. 26% ±50c (mejor
  marca histórica; misma canción el 3-dic: 21%), sesgo −40c. Bajo C4 bien (G3 40%, F3 38%); en
  C4–D4 de la pista canta ~2,3 st bajo (el 3-dic ~3,2 st): el passaggio sigue siendo el punto.
  Notas largas: solo 22% se caen (antes 41–67%). Cansancio leve 27% → 21%. 61% de notas no llega.
- 2026-12-11: 20261211-161522-1bbcfe, So Far Away (Avenged Sevenfold), 150 s de voz. 17% ±50c
  (19% en la parte C3–C#4 de la pista). Pista E2–E4 con dobles voces/armonías (octava ok solo 76%,
  lo <C3 es ruido de pista). Cuando la pista va a D4–E4 se queda en ~A#3 (5% afinado): coro
  fuera de rango hoy → bajarla 2–3 st si se hace el ajuste de tono. Calienta: 15% → 20%;
  mejores tramos al final (5:00–5:10 36%). 37% de notas largas se caen.
- 2026-12-11: 20261211-162043-c4079c, Die For You (The Weeknd), 46 s de voz. 6% ±50c, sesgo −211c:
  pista casi toda en D4+ (hasta B4); llegó hasta G4 pero ~2,5 st bajo. Demasiado alta en tono
  original (descartada por ahora). Slow Dancing (John Mayer): el usuario dice que la voz tiene
  mucho efecto (sí se grabó después, ver abajo).
- 2026-12-11: 20261211-162945-fa62f3, Slow Dancing (John Mayer), 58 s de voz. 17% (19% en C3–B3,
  sesgo 0). Buen inicio 23–27%, se cae a 7–10% tras 1:40 (último tercio 8%). C4+ ~2,5 st bajo.
- 2026-12-11: 20261211-163316-20cf15, Drive (The Cars), 64 s de voz. 13%. Pista D#3–D#4, centro B3
  (más alta de lo estimado; 40% en C4+). En C4+ se queda en ~C4 (−2,3 st); en lo grave canta alto
  (+73c). 73% de notas largas se caen (peor marca).
- Patrón 11-dic: "comprime" la melodía, en lo grave canta alto y en lo agudo bajo; las 5 sesiones
  rinden 19% en pista C3–B3 y se hunden en C4+. Elegir canciones con centro ≤ A3 y techo ≤ C#4.
- 2026-12-11: 20261211-163952-97b59a, Losing My Religion (R.E.M.), 110 s de voz. 23% (25% en
  C3–B3). Pista F3–C4, centro A3 (cumple el criterio). C4 18% (mejor que en otras, 3–12%) aunque
  sesgo −168c en C4 (23 s). Calienta: 16% → 30%, mejor tramo 3:30–3:40 44%. 65% notas largas se caen.
- 2026-12-11: 20261211-164434-228df1, Riders on the Storm (The Doors), 60 s de voz. 17%, sesgo −101c.
  Pista C#3–A3, centro E3 (más grave que su centro G#3): A3 y G3 ~2 st bajo. Ataque más rápido (50 ms).
- Ranking al 11-dic (±50c): PSV 26/21/21%, Losing My Religion 23%, Two Ghosts 19%, Do I Wanna Know?
  18% (20% filtrado), Fluorescent Adolescent/So Far Away/Slow Dancing/Riders 17%. Peores: Daylight 4%,
  Saturno 5%, Die For You 6%, Flaca 8%.
- 2026-12-11: 20261211-165018-cdb3d6, Do I Wanna Know? (2ª vez), 125 s de voz, sin cantar los coros
  del baterista. 23% total (9-dic: 18%); solo línea de Alex (pista C3–C#4) 26% (9-dic: 19%), sesgo
  −15c. C4–C#4 25% (antes 18%), la mejor marca en esa zona. Cansancio 26% → 19%. 48% notas largas se caen.
  Ranking actualizado: Do I Wanna Know? 26% (línea de Alex) empata con PSV.
- 2026-12-11: 20261211-165525-21d751, Saturno (Pablo Alborán), 102 s de voz. 19% (3-dic: 5% con 20 s).
  Pista F#3–G#4, centro B3. C3–B3 23%; D4+ 12%, ahí canta ~C#4 (−2 st), G4/F#4 −3/−4 st.
  Solo 23% notas largas se caen; 56% no llega (mejor marca). Cansancio 21% → 15% (11ª sesión del día).

- 2026-12-14: 20261214-151541-0af269, Do I Wanna Know? (3ª vez), 117 s de voz (33 s descartados por
  ruido, el doble de lo habitual). 18% total, línea de Alex (pista <D4) 20% sesgo −56c: vuelve al
  nivel del 9-dic (11-dic: 26%). C4–C#4 17% (−107c), D4+ 5% (−256c). Arranque en frío: 0:00–0:30 0%,
  mejor tramo 1:00–2:00 26%. A#3/B3 siguen bien (24–26%). 54% de notas largas se caen (11-dic: 48%).
  Primera sesión del día vs. la 10ª el 11-dic: calentar antes de grabar.

- 2026-12-14: 20261214-153216-6bcf5b, No pensé que era amor (PSV), 87 s de voz. 25% ±50c (11-dic: 26%),
  sesgo −29c. Lo grave mejora: D3–F3 29–32% (11-dic 20–38%, antes cantaba alto +60/+100c, hoy +25/+70c).
  B3 sigue −109c; C4 19% (antes 10%), C#4 2%. Termina fuerte: último tercio 34%, 3:00–3:20 42–46%
  (mejor tramo de su historial en esta canción). Bache en 0:30–0:50 (5–16%). 35% notas largas se caen.

- 2026-12-14: 20261214-153952-e13b14, So Far Away (A7X, 2ª vez), 169 s de voz. 18% ±50c (11-dic: 17%), sesgo +8c.
  Coro D4+: 20% (11-dic: 5%); ~45% del tiempo lo canta en su octava y ~40% una octava abajo; afinados en
  la octava real 1,3 s (antes 0,1 s): primeras notas reales arriba de D4. Estrofa grave sale alta: bajo F#3
  sesgo +95c (11-dic +48c; E3 +135c, D3 +274c). B3 −122c, C4 3%. Pista <C3 sigue siendo ruido (E2 1%).
  Sin cansancio (18% primer y último tercio). 50% notas largas se caen.

- 2026-12-14: 20261214-154741-3e8d70, Niñachay (William Luna, 2ª vez, tono original), 102 s de voz. 19% ±50c
  (9-dic: 13%), sesgo −139c. Rango usado sube a G#3–F4 (9-dic: F#3–D#4). Pista D4+ 12% (9-dic: 2%), 6,9 s
  afinados en la octava real (antes 0,4 s), casi todo en D4–E4; F#4–A4 ~3 st bajo. Bajo D4 32% (A#3/B3
  43–45%). Mejores tramos 4:00–4:10 44%, 0:50–1:00 42%; 2:30–3:30 casi 0%. 58% notas largas se caen.
  Corrección: 2:40–3:10 es la flauta (pista C#5–D5, el usuario no canta; no cuenta en el %). La pista F4+
  puede ser flauta encima de la voz: sin ella 25% ±50c, sesgo −101c. El "A#" del micrófono en los silencios es
  A#2 (~119 Hz = zumbido eléctrico de 120 Hz, 2×60 Hz), 13,9 s a volumen bajo, ya descartado por el análisis.

- 2026-12-18: 20261218-160315-f06107, So Far Away (A7X, 3ª vez), 168 s de voz. 19% ±50c (21% con --piso C3;
  11-dic 17%, 14-dic 18%), ±100c 39%, sesgo −42c (14-dic +8c). Calienta: primer tercio 20% → último 30%;
  3:20–3:30 64% (mejor tramo en esta canción), 4:50–5:00 46%. Flojos 1:10–1:40 y 2:00–2:10 (6–9%).
  Grave: G3 35%/F3 29% bien; D3 sigue alto (+241c, 14-dic +274c), E3 +40c. Agudo: B3 −96c (14-dic −122c),
  C4 −237c, D4/E4 ~−260c (15%/11%): esta vez cantó el coro en su octava pero ~2,5 st bajo (techo C#4),
  14-dic lo partía entre octava real y octava abajo. Notas largas 42% se caen (14-dic 50%).

- 2026-12-18: 20261218-160757-a74a05, Saturno (Pablo Alborán, 3ª vez, sin karaoke), 88 s de voz. 19% ±50c (11-dic 19%,
  3-dic 5%), ±100c 38%, sesgo −30c. Rango usado E3–F4 (11-dic E3–E4). C4 25% sesgo −46c y D4 25% −79c, E4 22% −128c:
  la mejor marca en C4–E4 de todo el historial (11-dic D4+ 12%). F#4–A4 sigue fuera (3–5%, ~3 st bajo).
  Bajo C4 20% (11-dic 22%): G3/G#3/A#3 salen altos (+75/+98c). Mejores tramos 1:30–1:40 37%, 1:50–2:00 29%;
  flojo 1:10–1:30 (7–14%). Sin calentamiento esta vez (18% → 16%). Solo 22% notas largas se caen, pero caída +52c.

- 2026-12-18: 20261218-161312-85bf8e, No pensé que era amor (PSV, 4ª vez, sin karaoke), 89 s de voz. **29% ±50c, récord
  histórico** (antes 26%, misma canción 11-dic; 3-dic 21%, 14-dic 25%). ±100c 53%, error mediano 93c (primera vez <100c),
  sesgo −3c. B3 36% −51c (14-dic −109c), D3 45%, A#3/F#3 33%. Sigue C#4 7% (−209c) y D4 −161c. Ataque 100 ms, 43% de
  notas no llega (11-dic 61%). Notas largas 29% se caen (14-dic 35%), caída +2c. Mejor tramo 1:10–1:20 53%; sin bajón
  (29% → 28%). Flojo el arranque 0:00–0:10 19% y 2:50–3:10 22%.

- 2026-12-18: 20261218-162316-41131f, Do I Wanna Know? (4ª vez, sin karaoke), 109 s de voz. 21% ±50c (línea de Alex <D4: 23%;
  9-dic 20%, 11-dic 26%, 14-dic 20%), ±100c 43%, sesgo −46c. C4 (25,6 s, la nota más larga de la pista) 23% −82c y C#4 24% −86c:
  se mantiene la mejora del 11-dic en C4–C#4. A#3 28% sesgo 0. G3 sale alto (+80c, 14%). D4 15%, D#4/E4 ~2–3 st bajo.
  Ataque 100 ms pero 69% de notas no llega; 38% notas largas se caen (14-dic 54%). Mejores tramos 2:10–2:20 39%,
  3:00–3:10 34%; flojos 0:30–0:40 8% y el final 3:10–3:30 9–12%. Constante 21% → 20%.

- 2026-12-18: 20261218-163921-873240, Stomach Tied In Knots (Sleeping With Sirens, 1ª vez, sin karaoke), 95 s de voz.
  14% ±50c, ±100c 29%, sesgo −87c. Pista F#3–A4, centro C4: no cumple el criterio (centro ≤ A3, techo ≤ C#4).
  Bajo D4: 20% (C#3 53%, C#4 23% −66c, B3 21%; A3 sale alto +109c). D4+: 6%, sesgo −236c (D4–G#4 ~2–3 st bajo,
  F#4 1%). Se apaga: primer tercio 20% → último 9% (5ª sesión del día y la más aguda). Mejores 0:20–0:40 (24–28%).
  44% notas largas se caen. Candidata a ajuste de tono (−3 st) o a dejarla para más adelante.

## Pendientes / ideas futuras
- Opción: escanear la canción una vez al cargarla para fijar el rango exacto de ESA
  canción (en vez del fijo C2–C6 genérico). Más trabajo y menos predecible en polifonía.
- Notas fuera de C2–C6 se "aplastan" contra el borde del gráfico.
- Limpiar los ~9 servidores de respaldo muertos.
- La detección sobre música polifónica sigue la melodía dominante, no es perfecta.
- (2026-12-08) Ajuste de tono ± semitonos (pista + comparación) para cantar canciones bajadas
  (Sanz, William Luna, Falling…). Propuesto; el usuario dijo "todavía no".

## 2026-12-15 — Uso en celular
- CSS `@media (max-width: 640px)`: gráfico 540px de alto (etiquetas a 9px si H<600), controles en una columna,
  `.pitch-display` sticky abajo (Tu Nota / Nota de la Canción visibles mientras ves el gráfico), player de YouTube oculto si está vacío.
- Canvas del gráfico escalado por `devicePixelRatio` (nítido en celular); W/H siguen en px CSS.
- Wake Lock (`requestWakeLock`/`releaseWakeLock`): pantalla encendida mientras el micrófono está activo; se re-pide al volver a la pestaña.
- Aviso `.mobile-tip` (pantallas táctiles): audífonos con cable (sin cancelación de eco el mic capta el parlante), quitar modo silencio en iPhone.
- PWA/instalable: descartado por ahora.

## 2026-12-18 — Modo karaoke
- Bajo "Canción" hay un segundo selector: **versión karaoke/instrumental**. Arriba se sube la versión solo voz
  (guía) y abajo el karaoke. Suena el karaoke (elemento `<audio>` nativo, `karaokeEl`); la guía sigue en el grafo
  Web Audio hacia el analizador con `videoGainNode.gain = guideVolume` (0 por defecto = muda), así la línea roja y
  "Nota de la Canción" salen de la voz original.
- Sincronía (`syncGuide`, cada 200 ms + eventos play/pause/seeked/ratechange del karaoke):
  tVoz = tKaraoke − desfase; corrige si se separa más de 80 ms; antes del inicio de la voz la guía queda en pausa.
- Desfase (s, positivo = el karaoke tiene intro más larga): botones ±1/±0,1 y campo numérico; se guarda en
  localStorage por par de archivos (`pitchmonitor.karaokeOffsets`). Slider "Oír la voz guía" para cuadrarlo de oído.
- Subir otra versión con voz quita el karaoke; "Quitar karaoke" devuelve la guía audible.
- Sesiones: guardan `karaoke` y `karaokeOffset` (server.cjs los acepta); `st` sigue siendo el tiempo de la voz,
  así el análisis compara igual que siempre. `analizar-sesion.cjs` lo indica en la cabecera.
- Probado en Chrome headless con tonos sintéticos (A3/E4, desfase 2 s): la guía arranca a los 2 s, sigue al
  karaoke con ±0,01 s y el detector lee 220,0 / 329,7 Hz con la guía muda.
- Ojo: si el karaoke está en otro tono que el original, la línea roja no coincidirá con lo que suena.
