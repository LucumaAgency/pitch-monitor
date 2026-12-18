class FinalPitchMonitor {
    constructor() {
        this.audioContext = null;
        this.micStream = null;
        this.micAnalyser = null;
        this.micSource = null;
        this.youtubePlayer = null;
        this.isMonitoring = false;
        this.rafId = null;
        // El mismo servidor sirve la página y la API
        this.serverUrl = window.location.origin;
        
        // Para el audio del video
        this.videoAudioElement = null;
        this.videoAnalyser = null;
        this.videoSource = null;
        this.videoGainNode = null;
        
        this.noteStrings = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

        // Gráfico de pitch en el tiempo (estilo "Pitch Monitor")
        this.graphMinFreq = 65.41;   // C2
        this.graphMaxFreq = 1046.5;  // C6
        this.historyMax = 250;       // ~ ventana temporal
        this.micHistory = [];        // frecuencia detectada del micrófono (o null)
        this.songHistory = [];       // frecuencia detectada de la canción (o null)
        // Rango de detección de pitch (Hz)
        this.detectMinFreq = 70;
        this.detectMaxFreq = 1200;
        // Claridad mínima de la autocorrelación (0..1) para aceptar una nota
        this.micMinClarity = 0.65;
        this.songMinClarity = 0.5;

        // Grabación de sesión (para análisis posterior)
        this.session = null;          // sesión grabándose
        this.pendingSession = null;   // sesión detenida, aún sin guardar
        this.sessionSampleMs = 50;    // 20 muestras por segundo
        this.sessionMaxFrames = 36000; // ~30 min; al llegar se detiene sola
        this.sessionMinVoicedSec = 2;  // mínimo de voz para guardar
        this.sessionsStoreKey = 'pitchmonitor.sessions';
        this.songName = null;
        this.lastRms = { mic: 0, song: 0 };

        // Modo karaoke: suena la pista instrumental y la nota sale de la pista de voz (muda),
        // que se mantiene sincronizada con el karaoke + un desfase.
        this.karaokeEl = null;
        this.karaokeName = null;
        this.karaokeOffset = 0;     // segundos: tiempo karaoke − tiempo voz
        this.guideVolume = 0;       // 0..1, volumen de la voz guía en modo karaoke
        this.karaokeSyncTimer = null;
        this.karaokeOffsetsKey = 'pitchmonitor.karaokeOffsets';

        this.initializeEventListeners();

        // Dibujar la rejilla de notas al cargar (aunque no haya audio todavía)
        requestAnimationFrame(() => this.drawPitchGraph('waveformCanvas'));
    }
    
    initializeEventListeners() {
        document.getElementById('startMic').addEventListener('click', () => this.startMicrophone());
        document.getElementById('stopMic').addEventListener('click', () => this.stopMicrophone());
        const loadYt = document.getElementById('loadYoutube');
        if (loadYt) loadYt.addEventListener('click', () => this.loadYoutubeVideo());
        const audioFile = document.getElementById('audioFile');
        if (audioFile) audioFile.addEventListener('change', (e) => {
            const file = e.target.files && e.target.files[0];
            if (file) this.setupAudioAnalysisFromFile(file);
        });
        const on = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener('click', fn); };
        on('startSession', () => this.startSessionClicked());
        const kFile = document.getElementById('karaokeFile');
        if (kFile) kFile.addEventListener('change', (e) => {
            const file = e.target.files && e.target.files[0];
            if (file) this.setupKaraokeFromFile(file);
        });
        on('karaokeOff', () => this.clearKaraoke(true));
        document.querySelectorAll('[data-koff]').forEach(b => b.addEventListener('click', () =>
            this.setKaraokeOffset(this.karaokeOffset + Number(b.dataset.koff))));
        const kOff = document.getElementById('karaokeOffset');
        if (kOff) kOff.addEventListener('change', () => this.setKaraokeOffset(Number(kOff.value) || 0));
        const gVol = document.getElementById('guideVolume');
        if (gVol) gVol.addEventListener('input', () => {
            this.guideVolume = Number(gVol.value) / 100;
            const lbl = document.getElementById('guideVolumeLabel');
            if (lbl) lbl.textContent = gVol.value + '%';
            if (this.karaokeEl && this.videoGainNode) this.videoGainNode.gain.value = this.guideVolume;
        });
        on('stopSession', () => this.stopRecording('manual'));
        on('saveSession', () => this.saveSessionClicked());
        on('discardSession', () => this.discardSessionClicked());
        const list = document.getElementById('sessionList');
        if (list) list.addEventListener('click', (e) => this.onSessionListClick(e));
        // Avisar antes de cerrar la pestaña si hay una sesión sin guardar
        window.addEventListener('beforeunload', (e) => {
            if (this.session || this.pendingSession) { e.preventDefault(); e.returnValue = ''; }
        });
        this.updateSessionControls();
        this.renderSessionList();
    }

    // Analiza la nota de la canción desde un archivo local (MP3/WAV).
    // Fuente confiable: el navegador SÍ puede analizar audio local con Web Audio API,
    // a diferencia del stream de YouTube (bloqueado) o el iframe (cross-origin).
    async setupAudioAnalysisFromFile(file) {
        try {
            this.updateStatus('Cargando archivo de audio...', 'info');

            if (!this.audioContext) {
                this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
            }
            if (this.audioContext.state === 'suspended') {
                await this.audioContext.resume();
            }

            // Canción nueva: el karaoke anterior era de otra canción
            this.clearKaraoke(false);

            // Limpiar cualquier fuente de video/audio previa
            if (this.videoAudioElement) {
                this.videoAudioElement.pause();
                if (this.videoSource) this.videoSource.disconnect();
                if (this.videoGainNode) this.videoGainNode.disconnect();
            }

            // Canción nueva: si se estaba grabando, la sesión se detiene (queda para guardar)
            this.songName = file.name;
            if (window.lyricsPanel) window.lyricsPanel.setSong(file.name, null);
            if (this.session) this.stopRecording('song-change');

            this.videoAudioElement = new Audio();
            this.videoAudioElement.src = URL.createObjectURL(file);
            this.videoAudioElement.preload = 'auto';
            this.videoAudioElement.controls = true;
            this.videoAudioElement.style.width = '100%';

            // Con MP3 no se usa YouTube: ocultar y detener el player para no duplicar audio
            if (this.youtubePlayer && typeof this.youtubePlayer.stopVideo === 'function') {
                this.youtubePlayer.stopVideo();
            }
            const ytBox = document.getElementById('youtubePlayer');
            if (ytBox) ytBox.style.display = 'none';
            const ytControls = document.getElementById('videoControls');
            if (ytControls) ytControls.style.display = 'none';

            // Mostrar el reproductor para que el usuario controle play/pausa/seek
            const playerBox = document.getElementById('audioFilePlayer');
            if (playerBox) {
                playerBox.innerHTML = '';
                playerBox.appendChild(this.videoAudioElement);
            }

            await new Promise((resolve, reject) => {
                this.videoAudioElement.addEventListener('canplay', resolve, { once: true });
                this.videoAudioElement.addEventListener('error', () => reject(new Error('Formato de audio no soportado')), { once: true });
                this.videoAudioElement.load();
            });

            this.videoSource = this.audioContext.createMediaElementSource(this.videoAudioElement);
            this.videoAnalyser = this.audioContext.createAnalyser();
            this.videoAnalyser.fftSize = 4096;
            this.videoAnalyser.smoothingTimeConstant = 0.8;

            // A diferencia de YouTube (que suena por el iframe), el archivo local
            // debe escucharse: no se silencia.
            this.videoGainNode = this.audioContext.createGain();
            this.videoGainNode.gain.value = 1;

            this.videoSource.connect(this.videoAnalyser);
            this.videoSource.connect(this.videoGainNode);
            this.videoGainNode.connect(this.audioContext.destination);

            // Al terminar la canción se detiene la grabación (queda para guardar)
            this.videoAudioElement.addEventListener('ended', () => {
                // En modo karaoke manda el final del karaoke, no el de la voz
                if (this.session && !this.karaokeEl) this.stopRecording('song-ended');
            });

            if (window.lyricsPanel) window.lyricsPanel.setSong(file.name, this.videoAudioElement);

            this.videoAudioElement.play().catch(() => {});
            this.updateStatus('Canción lista. Reproduce el audio y canta para comparar.', 'success');

            if (!this.isMonitoring) this.startMonitoring();

        } catch (error) {
            console.error('Error al cargar archivo de audio:', error);
            this.updateStatus('Error: no se pudo leer el archivo de audio', 'error');
        }
    }
    
    // ==========================================
    // Modo karaoke
    // ==========================================
    async setupKaraokeFromFile(file) {
        const guide = this.videoAudioElement;
        if (!guide || !this.videoGainNode) {
            this.updateStatus('Primero sube la versión con voz (arriba); luego la versión karaoke.', 'error');
            const kFile = document.getElementById('karaokeFile');
            if (kFile) kFile.value = '';
            return;
        }
        this.clearKaraoke(false);
        if (this.session) this.stopRecording('song-change');

        const k = new Audio();
        k.src = URL.createObjectURL(file);
        k.preload = 'auto';
        k.controls = true;
        k.style.width = '100%';
        try {
            await new Promise((resolve, reject) => {
                k.addEventListener('canplay', resolve, { once: true });
                k.addEventListener('error', () => reject(new Error('Formato no soportado')), { once: true });
                k.load();
            });
        } catch (e) {
            this.updateStatus('Error: no se pudo leer el archivo karaoke', 'error');
            return;
        }

        this.karaokeEl = k;
        this.karaokeName = file.name;
        guide.pause();
        guide.controls = false;
        guide.style.display = 'none';
        const playerBox = document.getElementById('audioFilePlayer');
        if (playerBox) playerBox.appendChild(k);

        // La voz pasa solo al analizador: se escucha únicamente si se sube "Oír la voz guía"
        this.videoGainNode.gain.value = this.guideVolume;

        const sync = () => this.syncGuide();
        k.addEventListener('play', sync);
        k.addEventListener('pause', sync);
        k.addEventListener('seeked', sync);
        k.addEventListener('ratechange', sync);
        k.addEventListener('ended', () => {
            if (this.session) this.stopRecording('song-ended');
        });
        this.karaokeSyncTimer = setInterval(sync, 200);

        const saved = this.loadKaraokeOffsets()[this.karaokeKey()];
        this.setKaraokeOffset(Number.isFinite(saved) ? saved : 0);

        const controls = document.getElementById('karaokeControls');
        if (controls) controls.style.display = '';
        const st = document.getElementById('karaokeStatus');
        if (st) st.textContent = `Karaoke activo: suena "${file.name}", la nota sale de "${this.songName}".`;

        k.play().catch(() => {});
        this.updateStatus('Modo karaoke listo. La línea roja es la voz original (muda); canta encima.', 'success');
        if (!this.isMonitoring) this.startMonitoring();
    }

    // Mantiene la voz (muda) en el mismo punto que el karaoke: tVoz = tKaraoke − desfase
    syncGuide() {
        const k = this.karaokeEl, g = this.videoAudioElement;
        if (!k || !g) return;
        if (g.playbackRate !== k.playbackRate) g.playbackRate = k.playbackRate;
        const target = k.currentTime - this.karaokeOffset;
        const dur = Number.isFinite(g.duration) ? g.duration : Infinity;
        if (k.paused || target < 0 || target >= dur) {
            if (!g.paused) g.pause();
            // Dejar la voz preparada en su punto de arranque
            const park = Math.min(Math.max(target, 0), dur);
            if (Math.abs(g.currentTime - park) > 0.05) g.currentTime = park;
            return;
        }
        if (Math.abs(g.currentTime - target) > 0.08) g.currentTime = target;
        if (g.paused) g.play().catch(() => {});
    }

    setKaraokeOffset(sec) {
        this.karaokeOffset = Math.round(sec * 100) / 100;
        const inp = document.getElementById('karaokeOffset');
        if (inp) inp.value = this.karaokeOffset.toFixed(2);
        if (this.karaokeEl) {
            const all = this.loadKaraokeOffsets();
            all[this.karaokeKey()] = this.karaokeOffset;
            try { localStorage.setItem(this.karaokeOffsetsKey, JSON.stringify(all)); } catch (e) {}
            this.syncGuide();
        }
    }

    karaokeKey() { return `${this.songName}||${this.karaokeName}`; }

    loadKaraokeOffsets() {
        try { return JSON.parse(localStorage.getItem(this.karaokeOffsetsKey)) || {}; } catch (e) { return {}; }
    }

    // Sale del modo karaoke; con restoreGuide la voz vuelve a sonar y a tener controles
    clearKaraoke(restoreGuide) {
        if (!this.karaokeEl) return;
        if (this.session) this.stopRecording('song-change');
        clearInterval(this.karaokeSyncTimer);
        this.karaokeSyncTimer = null;
        this.karaokeEl.pause();
        this.karaokeEl.remove();
        URL.revokeObjectURL(this.karaokeEl.src);
        this.karaokeEl = null;
        this.karaokeName = null;
        const controls = document.getElementById('karaokeControls');
        if (controls) controls.style.display = 'none';
        const kFile = document.getElementById('karaokeFile');
        if (kFile) kFile.value = '';
        const g = this.videoAudioElement;
        if (restoreGuide && g) {
            g.pause();
            g.controls = true;
            g.style.display = '';
            if (this.videoGainNode) this.videoGainNode.gain.value = 1;
            this.updateStatus('Karaoke quitado: vuelve a sonar la versión con voz.', 'info');
        }
    }

    async startMicrophone() {
        try {
            this.updateStatus('Solicitando acceso al micrófono...', 'info');
            
            if (!this.audioContext) {
                this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
                console.log('AudioContext creado, sampleRate:', this.audioContext.sampleRate);
            }
            // En móvil/iOS el contexto arranca suspendido: sin resume() el
            // analyser del micrófono no recibe audio y "Tu Nota" queda en '--'.
            if (this.audioContext.state === 'suspended') {
                await this.audioContext.resume();
            }

            this.micStream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    echoCancellation: false,
                    noiseSuppression: false,
                    autoGainControl: false
                } 
            });
            
            this.micSource = this.audioContext.createMediaStreamSource(this.micStream);
            this.micAnalyser = this.audioContext.createAnalyser();
            this.micAnalyser.fftSize = 4096;
            this.micAnalyser.smoothingTimeConstant = 0.8;
            
            this.micSource.connect(this.micAnalyser);
            
            document.getElementById('startMic').disabled = true;
            document.getElementById('stopMic').disabled = false;
            
            this.requestWakeLock();
            this.updateStatus('Micrófono activo. ¡Canta!', 'success');
            this.startMonitoring();
            return true;
            
        } catch (error) {
            console.error('Error al acceder al micrófono:', error);
            this.updateStatus('Error: No se pudo acceder al micrófono', 'error');
            return false;
        }
    }
    
    // Mantener la pantalla encendida mientras el micrófono está activo
    // (en el celular la pantalla se apaga y corta el micrófono).
    async requestWakeLock() {
        if (!('wakeLock' in navigator) || this.wakeLock) return;
        try {
            this.wakeLock = await navigator.wakeLock.request('screen');
            this.wakeLock.addEventListener('release', () => { this.wakeLock = null; });
        } catch (e) {
            console.warn('Wake Lock no disponible:', e && e.message);
        }
        if (!this.wakeLockListener) {
            // El sistema suelta el bloqueo al cambiar de pestaña; se pide de nuevo al volver
            this.wakeLockListener = () => {
                if (document.visibilityState === 'visible' && this.micStream) this.requestWakeLock();
            };
            document.addEventListener('visibilitychange', this.wakeLockListener);
        }
    }

    releaseWakeLock() {
        if (this.wakeLock) {
            this.wakeLock.release().catch(() => {});
            this.wakeLock = null;
        }
    }

    stopMicrophone() {
        this.releaseWakeLock();
        if (this.session) this.stopRecording('mic-stop');
        if (this.micStream) {
            this.micStream.getTracks().forEach(track => track.stop());
            this.micStream = null;
        }
        
        if (this.micSource) {
            this.micSource.disconnect();
            this.micSource = null;
        }
        
        document.getElementById('startMic').disabled = false;
        document.getElementById('stopMic').disabled = true;
        
        this.updateStatus('Micrófono detenido', 'info');
        
        if (!this.videoAnalyser) {
            this.stopMonitoring();
        }
    }
    
    async loadYoutubeVideo() {
        const url = document.getElementById('youtubeUrl').value;
        if (!url) {
            this.updateStatus('Por favor, ingresa una URL de YouTube', 'error');
            return;
        }
        
        const videoId = this.extractVideoId(url);
        if (!videoId) {
            this.updateStatus('URL de YouTube inválida', 'error');
            return;
        }
        
        this.updateStatus('Cargando video y audio...', 'info');
        
        // Cargar iframe de YouTube para visualización
        this.loadYoutubeIframe(videoId);
        
        // Configurar audio para análisis
        await this.setupAudioAnalysis(videoId);
    }
    
    extractVideoId(url) {
        const regex = /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/)([^&\n?#]+)/;
        const match = url.match(regex);
        return match ? match[1] : null;
    }
    
    loadYoutubeIframe(videoId) {
        const container = document.getElementById('youtubePlayer');
        container.style.display = ''; // reaparecer si un MP3 lo ocultó
        container.innerHTML = '';

        if (!this.youtubePlayer) {
            this.youtubePlayer = new YT.Player('youtubePlayer', {
                height: '100%',
                width: '100%',
                videoId: videoId,
                playerVars: {
                    'autoplay': 0,
                    'controls': 0,
                    'modestbranding': 1,
                    'rel': 0
                },
                events: {
                    'onReady': (event) => this.onPlayerReady(event),
                    'onStateChange': (event) => this.onPlayerStateChange(event)
                }
            });
        } else {
            this.youtubePlayer.loadVideoById(videoId);
        }
    }
    
    async setupAudioAnalysis(videoId) {
        try {
            if (!this.audioContext) {
                this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
                console.log('AudioContext creado para video, sampleRate:', this.audioContext.sampleRate);
            }
            
            // Limpiar elementos anteriores
            if (this.videoAudioElement) {
                this.videoAudioElement.pause();
                this.videoAudioElement.remove();
                if (this.videoSource) {
                    this.videoSource.disconnect();
                }
                if (this.videoGainNode) {
                    this.videoGainNode.disconnect();
                }
            }
            
            // Crear nuevo elemento de audio
            this.videoAudioElement = new Audio();
            this.videoAudioElement.crossOrigin = 'anonymous';
            this.videoAudioElement.src = `${this.serverUrl}/api/youtube-stream/${videoId}`;
            this.videoAudioElement.preload = 'auto';
            
            // Esperar a que el audio esté listo
            await new Promise((resolve, reject) => {
                this.videoAudioElement.addEventListener('canplay', resolve, { once: true });
                this.videoAudioElement.addEventListener('error', reject, { once: true });
                this.videoAudioElement.load();
            });
            
            console.log('Audio cargado, configurando Web Audio API...');
            
            // Crear nodos de Web Audio API
            this.videoSource = this.audioContext.createMediaElementSource(this.videoAudioElement);
            this.videoAnalyser = this.audioContext.createAnalyser();
            this.videoAnalyser.fftSize = 4096;
            this.videoAnalyser.smoothingTimeConstant = 0.8;
            
            // Crear GainNode para controlar el volumen de salida
            this.videoGainNode = this.audioContext.createGain();
            this.videoGainNode.gain.value = 0; // Silenciar la salida para evitar doble audio
            
            // Conectar: source -> analyser (para análisis)
            //                  -> gainNode -> destination (silenciado)
            this.videoSource.connect(this.videoAnalyser);
            this.videoSource.connect(this.videoGainNode);
            this.videoGainNode.connect(this.audioContext.destination);
            
            console.log('Análisis de audio configurado correctamente');
            this.updateStatus('Audio del video listo para análisis', 'success');
            
        } catch (error) {
            console.error('Error al configurar audio:', error);
            this.updateStatus('Error: Asegúrate de que el servidor Node.js esté corriendo (npm start)', 'error');
        }
    }
    
    onPlayerReady(event) {
        this.updateStatus('Video de YouTube cargado', 'success');
        this.setupVideoControls();
        document.getElementById('videoControls').style.display = 'flex';
    }
    
    onPlayerStateChange(event) {
        if (event.data === YT.PlayerState.PLAYING) {
            this.updateStatus('Reproduciendo video...', 'success');
            document.getElementById('playPause').textContent = '⏸️ Pause';
            
            // Sincronizar y reproducir audio de análisis
            if (this.videoAudioElement) {
                const currentTime = this.youtubePlayer.getCurrentTime();
                this.videoAudioElement.currentTime = currentTime;
                this.videoAudioElement.play().then(() => {
                    console.log('Audio de análisis reproduciendo');
                }).catch(err => {
                    console.error('Error al reproducir audio:', err);
                });
            }
            
            if (!this.isMonitoring) {
                this.startMonitoring();
            }
        } else if (event.data === YT.PlayerState.PAUSED) {
            document.getElementById('playPause').textContent = '▶️ Play';
            if (this.videoAudioElement) {
                this.videoAudioElement.pause();
            }
        }
        
        this.updateTimeDisplay();
    }
    
    setupVideoControls() {
        const playPauseBtn = document.getElementById('playPause');
        const muteBtn = document.getElementById('muteUnmute');
        const volumeSlider = document.getElementById('volumeSlider');
        
        playPauseBtn.onclick = () => {
            const state = this.youtubePlayer.getPlayerState();
            if (state === YT.PlayerState.PLAYING) {
                this.youtubePlayer.pauseVideo();
            } else {
                this.youtubePlayer.playVideo();
            }
        };
        
        muteBtn.onclick = () => {
            if (this.youtubePlayer.isMuted()) {
                this.youtubePlayer.unMute();
                muteBtn.textContent = '🔊 Unmute';
            } else {
                this.youtubePlayer.mute();
                muteBtn.textContent = '🔇 Mute';
            }
        };
        
        volumeSlider.oninput = (e) => {
            this.youtubePlayer.setVolume(e.target.value);
        };
        
        // Sincronización periódica
        setInterval(() => {
            if (this.youtubePlayer && this.youtubePlayer.getCurrentTime) {
                this.updateTimeDisplay();
                
                // Mantener sincronización
                if (this.videoAudioElement && 
                    this.youtubePlayer.getPlayerState() === YT.PlayerState.PLAYING &&
                    !this.videoAudioElement.paused) {
                    const ytTime = this.youtubePlayer.getCurrentTime();
                    const audioTime = this.videoAudioElement.currentTime;
                    const diff = Math.abs(ytTime - audioTime);
                    
                    if (diff > 0.5) {
                        console.log(`Resincronizando: YT=${ytTime.toFixed(2)}s, Audio=${audioTime.toFixed(2)}s`);
                        this.videoAudioElement.currentTime = ytTime;
                    }
                }
            }
        }, 500); // Verificar cada 500ms
    }
    
    updateTimeDisplay() {
        if (!this.youtubePlayer || !this.youtubePlayer.getCurrentTime) return;
        
        const current = this.youtubePlayer.getCurrentTime();
        const duration = this.youtubePlayer.getDuration();
        
        const formatTime = (seconds) => {
            const mins = Math.floor(seconds / 60);
            const secs = Math.floor(seconds % 60);
            return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
        };
        
        document.getElementById('timeDisplay').textContent = 
            `${formatTime(current)} / ${formatTime(duration)}`;
    }
    
    startMonitoring() {
        this.isMonitoring = true;
        console.log('Iniciando monitoreo de pitch...');
        this.animate();
    }
    
    stopMonitoring() {
        this.isMonitoring = false;
        if (this.rafId) {
            cancelAnimationFrame(this.rafId);
        }
    }
    
    animate() {
        if (!this.isMonitoring) return;

        this.rafId = requestAnimationFrame(() => this.animate());

        // --- Micrófono (tu nota) ---
        let micPitch = -1;
        if (this.micAnalyser) {
            micPitch = this.detectPitch(this.micAnalyser, 'mic');
            if (micPitch && micPitch > 0) {
                const note = this.frequencyToNote(micPitch);
                document.getElementById('userNote').textContent = note.note;
                document.getElementById('userFreq').textContent = `${micPitch.toFixed(1)} Hz`;
            } else {
                document.getElementById('userNote').textContent = '--';
                document.getElementById('userFreq').textContent = '0 Hz';
            }
        }

        // --- Canción (nota del video/archivo) ---
        let songPitch = -1;
        if (this.videoAnalyser && this.videoAudioElement && !this.videoAudioElement.paused) {
            const dataArray = new Uint8Array(this.videoAnalyser.frequencyBinCount);
            this.videoAnalyser.getByteFrequencyData(dataArray);
            const avgVolume = dataArray.reduce((a, b) => a + b, 0) / dataArray.length;

            if (avgVolume > 3) {
                songPitch = this.detectPitch(this.videoAnalyser, 'song');
            }
            if (songPitch && songPitch > 0) {
                const note = this.frequencyToNote(songPitch);
                document.getElementById('videoNote').textContent = note.note;
                document.getElementById('videoFreq').textContent = `${songPitch.toFixed(1)} Hz`;
            } else {
                document.getElementById('videoNote').textContent = '--';
                document.getElementById('videoFreq').textContent = '0 Hz';
            }
        }

        // --- Historial y gráfico de pitch en el tiempo ---
        this.pushHistory(this.micHistory, micPitch > 0 ? micPitch : null);
        this.pushHistory(this.songHistory, songPitch > 0 ? songPitch : null);
        this.drawPitchGraph('waveformCanvas');

        this.updateMatchLevel();
        this.recordFrame(micPitch, songPitch);
    }

    // ==========================================
    // Grabación de sesión (Comenzar / Detener / Guardar / Descartar)
    // ==========================================
    async startSessionClicked() {
        if (this.session) return;
        if (this.pendingSession && !confirm('Hay una sesión detenida sin guardar. ¿Descartarla y empezar otra?')) return;
        this.pendingSession = null;
        if (!this.micStream) {
            const ok = await this.startMicrophone();
            if (!ok) return;
        }
        this.session = {
            v: 1,
            clientId: Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
            startedAt: new Date().toISOString(),
            song: this.songName,
            karaoke: this.karaokeEl ? this.karaokeName : null,
            karaokeOffset: this.karaokeEl ? this.karaokeOffset : null,
            sampleMs: this.sessionSampleMs,
            userAgent: navigator.userAgent,
            t0: performance.now(),
            lastSample: -Infinity,
            frames: { t: [], st: [], mic: [], song: [], rms: [] }
        };
        if (!this.isMonitoring) this.startMonitoring();
        this.showSessionResult('');
        this.updateSessionControls();
    }

    recordFrame(micPitch, songPitch) {
        const s = this.session;
        if (!s) return;
        const now = performance.now();
        if (now - s.lastSample < this.sessionSampleMs) return;
        s.lastSample = now;

        const songPlaying = this.videoAudioElement && !this.videoAudioElement.paused;
        const f = s.frames;
        f.t.push(Math.round(now - s.t0));
        f.st.push(songPlaying ? Math.round(this.videoAudioElement.currentTime * 100) / 100 : null);
        f.mic.push(micPitch > 0 ? Math.round(micPitch * 10) / 10 : null);
        f.song.push(songPitch > 0 ? Math.round(songPitch * 10) / 10 : null);
        f.rms.push(Math.round(this.lastRms.mic * 10000) / 10000);

        if (f.t.length % 10 === 0) this.updateSessionControls();
        if (f.t.length >= this.sessionMaxFrames) this.stopRecording('max-length');
    }

    // Detiene la grabación; la sesión queda pendiente para Guardar o Descartar
    stopRecording(reason) {
        const s = this.session;
        if (!s) return;
        this.session = null;
        s.endedAt = new Date().toISOString();
        s.endReason = reason;
        this.pendingSession = s;
        const voicedSec = s.frames.mic.filter(v => v !== null).length * s.sampleMs / 1000;
        if (voicedSec < this.sessionMinVoicedSec) {
            this.showSessionResult(`Sesión detenida, pero casi no se detectó voz (${voicedSec.toFixed(1)} s). Descártala o vuelve a grabar.`);
        } else {
            this.showSessionResult(`Sesión detenida: ${this.quickSummary(s.frames)} ¿La guardas?`);
        }
        this.updateSessionControls();
    }

    async saveSessionClicked() {
        if (this.session) this.stopRecording('manual');
        const s = this.pendingSession;
        if (!s) return;
        const voicedSec = s.frames.mic.filter(v => v !== null).length * s.sampleMs / 1000;
        if (voicedSec < this.sessionMinVoicedSec) {
            this.showSessionResult(`No se guarda: hace falta al menos ${this.sessionMinVoicedSec} s de voz detectada.`);
            return;
        }
        const payload = JSON.stringify({
            v: s.v, clientId: s.clientId, startedAt: s.startedAt,
            endedAt: s.endedAt, endReason: s.endReason,
            song: s.song, karaoke: s.karaoke, karaokeOffset: s.karaokeOffset,
            sampleMs: s.sampleMs, userAgent: s.userAgent,
            frames: s.frames
        });
        const summary = this.quickSummary(s.frames);
        this.showSessionResult('Guardando sesión...');
        const saveBtn = document.getElementById('saveSession');
        if (saveBtn) saveBtn.disabled = true;
        try {
            const r = await fetch(this.serverUrl + '/api/sessions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: payload
            });
            if (!r.ok) throw new Error('HTTP ' + r.status);
            const data = await r.json();
            const list = this.loadSessionList();
            list.unshift({ id: data.id, token: data.deleteToken, startedAt: s.startedAt,
                song: s.song, voicedS: data.meta ? data.meta.voicedS : Math.round(voicedSec), summary });
            this.storeSessionList(list);
            this.pendingSession = null;
            this.showSessionResult(`✅ Sesión guardada. ${summary} Pídele a Claude: "analiza mi última sesión".`);
            this.renderSessionList();
        } catch (err) {
            console.error('No se pudo guardar la sesión:', err);
            this.showSessionResult('⚠️ No se pudo guardar la sesión en el servidor. Intenta de nuevo.');
        }
        this.updateSessionControls();
    }

    discardSessionClicked() {
        if (this.session) this.stopRecording('manual');
        if (!this.pendingSession) return;
        if (!confirm('¿Descartar la sesión sin guardarla?')) return;
        this.pendingSession = null;
        this.showSessionResult('Sesión descartada.');
        this.updateSessionControls();
    }

    // Resumen rápido para mostrar al usuario
    quickSummary(f) {
        const voicedSec = f.mic.filter(v => v !== null).length * this.sessionSampleMs / 1000;
        let both = 0, within = 0;
        for (let i = 0; i < f.mic.length; i++) {
            if (f.mic[i] && f.song[i]) {
                both++;
                let c = 1200 * Math.log2(f.mic[i] / f.song[i]);
                c -= Math.round(c / 1200) * 1200; // ignora diferencias de octava
                if (Math.abs(c) <= 50) within++;
            }
        }
        let txt = `${Math.round(voicedSec)} s cantando.`;
        if (both >= 40) txt += ` Afinado con la canción el ${Math.round(within / both * 100)}% del tiempo.`;
        return txt;
    }

    updateSessionControls() {
        const rec = !!this.session, pending = !!this.pendingSession;
        const set = (id, dis) => { const el = document.getElementById(id); if (el) el.disabled = dis; };
        set('startSession', rec);
        set('stopSession', !rec);
        set('saveSession', !rec && !pending);
        set('discardSession', !rec && !pending);
        const el = document.getElementById('sessionIndicator');
        if (!el) return;
        if (rec) {
            const secs = Math.round((performance.now() - this.session.t0) / 1000);
            const mm = Math.floor(secs / 60), ss = String(secs % 60).padStart(2, '0');
            el.textContent = `● Grabando ${mm}:${ss}` + (this.session.song ? ` · ${this.session.song}` : '');
            el.className = 'session-indicator recording';
        } else if (pending) {
            el.textContent = '■ Sesión detenida, sin guardar';
            el.className = 'session-indicator pending';
        } else {
            el.textContent = 'Sin sesión en curso';
            el.className = 'session-indicator';
        }
    }

    showSessionResult(msg) {
        const el = document.getElementById('sessionResult');
        if (el) el.textContent = msg;
    }

    // --- Lista de sesiones guardadas (en este navegador) ---
    loadSessionList() {
        try { return JSON.parse(localStorage.getItem(this.sessionsStoreKey)) || []; } catch (e) { return []; }
    }

    storeSessionList(list) {
        try { localStorage.setItem(this.sessionsStoreKey, JSON.stringify(list)); } catch (e) { /* almacenamiento lleno o bloqueado */ }
    }

    renderSessionList() {
        const box = document.getElementById('sessionList');
        if (!box) return;
        const list = this.loadSessionList();
        box.innerHTML = '';
        if (!list.length) {
            box.innerHTML = '<p class="session-empty">Todavía no guardaste sesiones en este navegador.</p>';
            return;
        }
        for (const it of list) {
            const row = document.createElement('div');
            row.className = 'session-row';
            const d = new Date(it.startedAt);
            const when = isNaN(d) ? '' : d.toLocaleString('es-PE', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
            const info = document.createElement('div');
            info.className = 'session-info';
            const title = document.createElement('strong');
            title.textContent = `${when} · ${it.song || 'sin canción'}`;
            const sum = document.createElement('span');
            sum.textContent = it.summary || `${it.voicedS} s cantando.`;
            const idEl = document.createElement('code');
            idEl.textContent = it.id;
            info.append(title, sum, idEl);
            const actions = document.createElement('div');
            actions.className = 'session-actions';
            const copy = document.createElement('button');
            copy.textContent = 'Copiar ID';
            copy.dataset.action = 'copy';
            copy.dataset.id = it.id;
            const del = document.createElement('button');
            del.textContent = 'Borrar';
            del.className = 'danger';
            del.dataset.action = 'delete';
            del.dataset.id = it.id;
            actions.append(copy, del);
            row.append(info, actions);
            box.appendChild(row);
        }
    }

    async onSessionListClick(e) {
        const btn = e.target.closest('button[data-action]');
        if (!btn) return;
        const id = btn.dataset.id;
        if (btn.dataset.action === 'copy') {
            try { await navigator.clipboard.writeText(id); btn.textContent = '¡Copiado!'; }
            catch (err) { prompt('Copia el ID:', id); }
            setTimeout(() => { btn.textContent = 'Copiar ID'; }, 1500);
            return;
        }
        if (btn.dataset.action === 'delete') {
            if (!confirm('¿Borrar esta sesión del servidor? No se puede deshacer.')) return;
            const list = this.loadSessionList();
            const it = list.find(x => x.id === id);
            btn.disabled = true;
            try {
                const r = await fetch(`${this.serverUrl}/api/sessions/${encodeURIComponent(id)}`, {
                    method: 'DELETE',
                    headers: { 'x-delete-token': (it && it.token) || '' }
                });
                if (!r.ok && r.status !== 404) throw new Error('HTTP ' + r.status);
                this.storeSessionList(list.filter(x => x.id !== id));
                this.renderSessionList();
                this.showSessionResult('Sesión borrada.');
            } catch (err) {
                console.error('No se pudo borrar:', err);
                btn.disabled = false;
                this.showSessionResult('⚠️ No se pudo borrar la sesión.');
            }
        }
    }

    pushHistory(arr, value) {
        arr.push(value);
        if (arr.length > this.historyMax) arr.shift();
    }

    // Mapea una frecuencia a la coordenada Y del gráfico (escala logarítmica de notas)
    freqToY(freq, height) {
        const logMin = Math.log2(this.graphMinFreq);
        const logMax = Math.log2(this.graphMaxFreq);
        const t = (Math.log2(freq) - logMin) / (logMax - logMin);
        return height - Math.max(0, Math.min(1, t)) * height;
    }

    midiToName(m) {
        const i = ((m % 12) + 12) % 12;
        const octave = Math.floor(m / 12) - 1;
        return this.noteStrings[i] + octave;
    }

    drawPitchGraph(canvasId) {
        const canvas = document.getElementById(canvasId);
        if (!canvas) return;

        const ctx = canvas.getContext('2d');
        // Nitidez en pantallas de alta densidad (celulares): el lienzo se dibuja
        // a la resolución real y se escala; W/H siguen en píxeles CSS.
        const dpr = Math.min(window.devicePixelRatio || 1, 3);
        const W = canvas.offsetWidth, H = canvas.offsetHeight;
        canvas.width = Math.round(W * dpr);
        canvas.height = Math.round(H * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        // Fondo oscuro
        ctx.fillStyle = '#2b2b2b';
        ctx.fillRect(0, 0, W, H);

        // Rejilla FIJA: una línea y etiqueta por CADA nota (C, C#, D, ...).
        // El rango no cambia con la canción, así las líneas no se mueven.
        const startMidi = Math.ceil(69 + 12 * Math.log2(this.graphMinFreq / 440));
        const endMidi = Math.floor(69 + 12 * Math.log2(this.graphMaxFreq / 440));
        // En pantallas bajas las 48 etiquetas no caben a 11px
        ctx.font = (H < 600 ? '9px' : '11px') + ' sans-serif';
        ctx.textBaseline = 'middle';
        for (let m = startMidi; m <= endMidi; m++) {
            const freq = 440 * Math.pow(2, (m - 69) / 12);
            const y = this.freqToY(freq, H);
            const isC = (((m % 12) + 12) % 12) === 0;
            ctx.strokeStyle = isC ? 'rgba(255,255,255,0.28)' : 'rgba(255,255,255,0.10)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(40, y);
            ctx.lineTo(W, y);
            ctx.stroke();
            // Etiqueta de TODAS las notas
            ctx.fillStyle = isC ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.5)';
            ctx.fillText(this.midiToName(m), 5, y);
        }

        // Líneas de pitch
        this.drawHistoryLine(ctx, this.songHistory, '#e0533d', W, H); // canción (rojo/naranja)
        this.drawHistoryLine(ctx, this.micHistory, '#33c1ff', W, H);  // tu voz (azul)
    }

    drawHistoryLine(ctx, history, color, W, H) {
        const n = this.historyMax;
        const step = W / (n - 1);
        ctx.strokeStyle = color;
        ctx.lineWidth = 2.5;
        ctx.lineJoin = 'round';
        let drawing = false;
        ctx.beginPath();
        for (let i = 0; i < history.length; i++) {
            const freq = history[i];
            const x = (i + (n - history.length)) * step;
            if (freq && freq > 0) {
                const y = this.freqToY(freq, H);
                if (!drawing) { ctx.moveTo(x, y); drawing = true; }
                else { ctx.lineTo(x, y); }
            } else {
                drawing = false; // corta la línea en silencios
            }
        }
        ctx.stroke();
    }
    
    detectPitch(analyser, source = '') {
        const bufferLength = analyser.fftSize;
        const buffer = new Float32Array(bufferLength);
        analyser.getFloatTimeDomainData(buffer);
        
        // Calcular RMS
        let rms = 0;
        for (let i = 0; i < buffer.length; i++) {
            rms += buffer[i] * buffer[i];
        }
        rms = Math.sqrt(rms / buffer.length);
        if (source === 'mic' || source === 'song') this.lastRms[source] = rms;

        // Umbral de ruido. El micrófono (sobre todo con autoGainControl off)
        // suele dar señal más débil que un MP3, así que usa un piso más bajo.
        // Mic 0.012: con 0.005 el zumbido eléctrico (~120 Hz = A#2/B2) se dibujaba en los silencios;
        // cantando el volumen va de ~0.02 a 0.05.
        const noiseFloor = source === 'mic' ? 0.012 : 0.01;
        if (rms < noiseFloor) {
            return -1;
        }

        // Claridad mínima (qué tan periódica es la señal): la voz pasa holgada,
        // el ruido de fondo no. La canción (polifónica) usa un umbral más bajo.
        const minClarity = source === 'mic' ? this.micMinClarity : this.songMinClarity;
        return this.improvedAutocorrelate(buffer, this.audioContext.sampleRate, minClarity);
    }
    
    // Autocorrelación (basada en cwilso/PitchDetect): salta el pico de lag 0
    // para evitar errores de octava, busca dentro del rango de frecuencia
    // válido y refina con interpolación parabólica.
    improvedAutocorrelate(buffer, sampleRate, minClarity = 0) {
        const SIZE = buffer.length;

        // Recortar silencio en los bordes para mejorar la correlación
        const thres = 0.2;
        let r1 = 0, r2 = SIZE - 1;
        for (let i = 0; i < SIZE / 2; i++) {
            if (Math.abs(buffer[i]) < thres) { r1 = i; break; }
        }
        for (let i = 1; i < SIZE / 2; i++) {
            if (Math.abs(buffer[SIZE - i]) < thres) { r2 = SIZE - i; break; }
        }
        const buf = buffer.subarray(r1, r2);
        const n = buf.length;
        if (n < 4) return -1;

        // Lags plausibles (período en muestras) para el rango de frecuencia
        const minLag = Math.max(2, Math.floor(sampleRate / this.detectMaxFreq));
        const maxLag = Math.min(n - 1, Math.floor(sampleRate / this.detectMinFreq) + 2);

        // Autocorrelación solo hasta maxLag (acota el coste)
        const c = new Array(maxLag + 1).fill(0);
        for (let lag = 0; lag <= maxLag; lag++) {
            let sum = 0;
            for (let j = 0; j < n - lag; j++) sum += buf[j] * buf[j + lag];
            c[lag] = sum;
        }

        // Saltar el pico inicial (lag 0): avanzar hasta la primera subida
        let d = 0;
        while (d < maxLag && c[d] > c[d + 1]) d++;

        // Máximo de correlación dentro del rango válido
        let maxval = -1, maxpos = -1;
        for (let lag = Math.max(d, minLag); lag <= maxLag; lag++) {
            if (c[lag] > maxval) { maxval = c[lag]; maxpos = lag; }
        }
        if (maxpos <= 0 || maxval <= 0) return -1;

        // Máximo pegado al borde de la banda = no hay un período real (típico del ruido,
        // que daba lecturas falsas de ~70 Hz)
        if (maxpos <= minLag || maxpos >= maxLag - 1) return -1;

        // Claridad: correlación en el período, normalizada por la energía (0..1)
        const clarity = (maxval / (n - maxpos)) / (c[0] / n);
        if (clarity < minClarity) return -1;

        // Interpolación parabólica para afinar el período. El ajuste se limita a ±1
        // muestra: con una curva casi plana se disparaba (lecturas falsas de >1 kHz).
        let T0 = maxpos;
        const x1 = c[T0 - 1] || 0, x2 = c[T0], x3 = c[T0 + 1] || 0;
        const a = (x1 + x3 - 2 * x2) / 2;
        const b = (x3 - x1) / 2;
        if (a) T0 = T0 - Math.max(-1, Math.min(1, b / (2 * a)));

        const freq = sampleRate / T0;
        if (freq < this.detectMinFreq || freq > this.detectMaxFreq) return -1;
        return freq;
    }
    
    frequencyToNote(frequency) {
        const A4 = 440;
        const C0 = A4 * Math.pow(2, -4.75);
        
        if (frequency > 0) {
            const halfStepsBelowMiddleC = 12 * Math.log2(frequency / C0);
            const octave = Math.floor(halfStepsBelowMiddleC / 12);
            const noteIndex = Math.round(halfStepsBelowMiddleC) % 12;
            
            return {
                note: this.noteStrings[noteIndex] + octave,
                cents: Math.round((halfStepsBelowMiddleC - Math.round(halfStepsBelowMiddleC)) * 100)
            };
        }
        
        return { note: '--', cents: 0 };
    }
    
    drawWaveform(analyser, canvasId) {
        const canvas = document.getElementById(canvasId);
        if (!canvas) return;
        
        const ctx = canvas.getContext('2d');
        const bufferLength = analyser.fftSize;
        const dataArray = new Uint8Array(bufferLength);
        
        canvas.width = canvas.offsetWidth;
        canvas.height = canvas.offsetHeight;
        
        analyser.getByteTimeDomainData(dataArray);
        
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#667eea';
        ctx.beginPath();
        
        const sliceWidth = canvas.width / bufferLength;
        let x = 0;
        
        for (let i = 0; i < bufferLength; i++) {
            const v = dataArray[i] / 128.0;
            const y = v * canvas.height / 2;
            
            if (i === 0) {
                ctx.moveTo(x, y);
            } else {
                ctx.lineTo(x, y);
            }
            
            x += sliceWidth;
        }
        
        ctx.lineTo(canvas.width, canvas.height / 2);
        ctx.stroke();
    }
    
    drawFrequencySpectrum(analyser, canvasId) {
        const canvas = document.getElementById(canvasId);
        if (!canvas) return;
        
        const ctx = canvas.getContext('2d');
        const bufferLength = analyser.frequencyBinCount;
        const dataArray = new Uint8Array(bufferLength);
        
        canvas.width = canvas.offsetWidth;
        canvas.height = canvas.offsetHeight;
        
        analyser.getByteFrequencyData(dataArray);
        
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        
        const barWidth = (canvas.width / bufferLength) * 10;
        let barHeight;
        let x = 0;
        
        for (let i = 0; i < bufferLength / 10; i++) {
            barHeight = (dataArray[i] / 255) * canvas.height * 0.8;
            
            const gradient = ctx.createLinearGradient(0, canvas.height - barHeight, 0, canvas.height);
            gradient.addColorStop(0, '#667eea');
            gradient.addColorStop(1, '#764ba2');
            
            ctx.fillStyle = gradient;
            ctx.fillRect(x, canvas.height - barHeight, barWidth - 2, barHeight);
            
            x += barWidth;
        }
    }
    
    updateMatchLevel() {
        const userNote = document.getElementById('userNote').textContent;
        const videoNote = document.getElementById('videoNote').textContent;
        
        if (userNote !== '--' && videoNote !== '--') {
            const userFreq = parseFloat(document.getElementById('userFreq').textContent);
            const videoFreq = parseFloat(document.getElementById('videoFreq').textContent);
            
            const difference = Math.abs(userFreq - videoFreq);
            const maxDifference = 50;
            const matchPercentage = Math.max(0, 100 - (difference / maxDifference * 100));
            
            document.getElementById('matchLevel').style.width = matchPercentage + '%';
            
            if (matchPercentage > 90) {
                this.updateStatus('¡Excelente! Estás afinado', 'success');
            } else if (matchPercentage > 70) {
                this.updateStatus('Casi... ajusta un poco', 'info');
            }
        }
    }
    
    updateStatus(message, type) {
        const statusEl = document.getElementById('status');
        statusEl.textContent = message;
        statusEl.className = `status ${type}`;
    }
}

// Inicializar la aplicación
let pitchMonitor;

window.addEventListener('DOMContentLoaded', () => {
    window.lyricsPanel = new LyricsPanel();
    pitchMonitor = new FinalPitchMonitor();
    console.log('Pitch Monitor inicializado');
});

function onYouTubeIframeAPIReady() {
    console.log('YouTube API lista');
}

// ---------------------------------------------------------------------------
// Letra al lado del gráfico. Se guarda en localStorage por nombre de archivo.
// Sin tiempos se muestra completa; con tiempos (LRC o marcados con Espacio
// mientras suena) resalta la línea actual y hace scroll solo.
// Líneas entre paréntesis = coros / segunda voz (se ven en otro color).
// ---------------------------------------------------------------------------
class LyricsPanel {
    constructor() {
        this.storeKey = 'pitchmonitor.lyrics';
        this.song = null;
        this.audio = null;
        this.lines = [];          // { text, time (s) | null, gap, bg }
        this.syncing = false;
        this.syncIndex = 0;       // próxima línea a marcar
        this.currentIndex = -1;
        this.rafId = null;
        this.$ = (id) => document.getElementById(id);
        const on = (id, fn) => { const el = this.$(id); if (el) el.addEventListener('click', fn); };
        on('lyricsEdit', () => this.openEditor());
        on('lyricsSave', () => this.saveEditor());
        on('lyricsCancel', () => this.closeEditor());
        on('lyricsClearTimes', () => this.clearTimes());
        on('lyricsSync', () => this.startSync());
        on('lyricsSyncDone', () => this.stopSync());
        on('lyricsMark', () => this.mark());
        on('lyricsUndo', () => this.undoMark());
        this.$('lyricsView').addEventListener('click', (e) => {
            const el = e.target.closest('.ly.timed');
            if (el && this.audio && !this.syncing) {
                this.audio.currentTime = Math.max(0, this.lines[+el.dataset.i].time - 0.3);
                this.audio.play().catch(() => {});
            }
        });
        document.addEventListener('keydown', (e) => {
            if (!this.syncing) return;
            const tag = (e.target.tagName || '').toLowerCase();
            if (tag === 'textarea' || tag === 'input') return;
            if (e.code === 'Space' || e.key === 'Enter') { e.preventDefault(); this.mark(); }
            else if (e.key === 'Backspace') { e.preventDefault(); this.undoMark(); }
        });
        this.render();
    }

    // ---- almacenamiento ----
    loadAll() { try { return JSON.parse(localStorage.getItem(this.storeKey)) || {}; } catch (e) { return {}; } }
    saveAll(all) { try { localStorage.setItem(this.storeKey, JSON.stringify(all)); } catch (e) { /* lleno o bloqueado */ } }
    keyFor(name) { return (name || '').replace(/\.[a-z0-9]{2,4}$/i, '').trim().toLowerCase(); }
    persist() {
        if (!this.song) return;
        const all = this.loadAll();
        if (this.lines.some(l => !l.gap)) all[this.keyFor(this.song)] = { lrc: this.toText(), updated: Date.now() };
        else delete all[this.keyFor(this.song)];
        this.saveAll(all);
    }

    setSong(name, audio) {
        if (this.syncing) this.stopSync();
        if (name !== this.song) {
            this.song = name;
            const saved = this.loadAll()[this.keyFor(name)];
            this.lines = saved ? this.parse(saved.lrc) : [];
            this.currentIndex = -1;
            this.closeEditor();
        }
        if (audio && audio !== this.audio) {
            this.audio = audio;
            ['play', 'seeked'].forEach(ev => audio.addEventListener(ev, () => this.loop()));
        }
        this.render();
    }

    // ---- formato: texto plano o LRC ----
    parse(text) {
        const lines = [];
        for (const raw of String(text).replace(/\r/g, '').split('\n')) {
            let line = raw.trim(), time = null;
            const m = line.match(/^\[(\d{1,2}):(\d{1,2}(?:[.:]\d{1,3})?)\]\s*/);
            if (m) { time = (+m[1]) * 60 + parseFloat(m[2].replace(':', '.')); line = line.slice(m[0].length).trim(); }
            else if (/^\[[a-z]+:.*\]$/i.test(line)) continue; // etiquetas LRC [ar:], [ti:]...
            if (!line) { if (lines.length && !lines[lines.length - 1].gap) lines.push({ gap: true }); continue; }
            lines.push({ text: line, time, gap: false, bg: /^\(.*\)$/.test(line) });
        }
        while (lines.length && lines[lines.length - 1].gap) lines.pop();
        return lines;
    }
    fmt(t) {
        const m = Math.floor(t / 60), s = t - m * 60;
        return `${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`;
    }
    toText() {
        return this.lines.map(l => l.gap ? '' : (l.time != null ? `[${this.fmt(l.time)}] ` : '') + l.text).join('\n');
    }
    hasTimes() { return this.lines.some(l => !l.gap && l.time != null); }

    // ---- editor ----
    openEditor() {
        if (this.syncing) this.stopSync();
        this.$('lyricsText').value = this.toText();
        this.$('lyricsEditor').hidden = false;
        this.$('lyricsText').focus();
    }
    closeEditor() { this.$('lyricsEditor').hidden = true; }
    saveEditor() {
        this.lines = this.parse(this.$('lyricsText').value);
        this.currentIndex = -1;
        this.persist();
        this.closeEditor();
        this.render();
    }
    clearTimes() {
        if (!confirm('¿Quitar todos los tiempos de esta letra?')) return;
        this.lines = this.parse(this.$('lyricsText').value);
        this.lines.forEach(l => { if (!l.gap) l.time = null; });
        this.$('lyricsText').value = this.toText();
    }

    // ---- sincronizar marcando con Espacio ----
    textIdx() { return this.lines.map((l, i) => l.gap ? -1 : i).filter(i => i >= 0); }
    startSync() {
        if (!this.audio || !this.lines.length) return;
        if (this.hasTimes() && !confirm('Esta letra ya tiene tiempos. ¿Volver a marcarlos desde el inicio?')) return;
        this.closeEditor();
        this.lines.forEach(l => { if (!l.gap) l.time = null; });
        this.syncing = true;
        this.syncIndex = 0;
        this.audio.currentTime = 0;
        this.audio.play().catch(() => {});
        this.$('lyricsSyncBar').hidden = false;
        this.render();
    }
    mark() {
        if (!this.syncing || !this.audio) return;
        const idx = this.textIdx();
        if (this.syncIndex >= idx.length) return;
        this.lines[idx[this.syncIndex]].time = Math.max(0, this.audio.currentTime - 0.15); // ~reacción
        this.syncIndex++;
        if (this.syncIndex >= idx.length) { this.stopSync(); return; }
        this.render();
    }
    undoMark() {
        if (!this.syncing || this.syncIndex === 0) return;
        this.syncIndex--;
        const line = this.lines[this.textIdx()[this.syncIndex]];
        if (this.audio && line.time != null) this.audio.currentTime = Math.max(0, line.time - 2);
        line.time = null;
        this.render();
    }
    stopSync() {
        this.syncing = false;
        this.$('lyricsSyncBar').hidden = true;
        this.persist();
        this.render();
    }

    // ---- seguimiento ----
    indexAt(t) {
        let found = -1;
        this.lines.forEach((l, i) => { if (!l.gap && l.time != null && l.time <= t) found = i; });
        return found;
    }
    loop() {
        if (this.rafId) return;
        const tick = () => {
            this.rafId = null;
            if (!this.audio) return;
            if (!this.syncing && this.hasTimes()) {
                const i = this.indexAt(this.audio.currentTime);
                if (i !== this.currentIndex) { this.currentIndex = i; this.highlight(); }
            }
            if (!this.audio.paused) this.rafId = requestAnimationFrame(tick);
        };
        this.rafId = requestAnimationFrame(tick);
    }
    highlight() {
        const view = this.$('lyricsView');
        const target = this.syncing ? this.textIdx()[this.syncIndex] : this.currentIndex;
        view.querySelectorAll('.ly').forEach(el => {
            const i = +el.dataset.i;
            el.classList.toggle('current', !this.syncing && i === this.currentIndex);
            el.classList.toggle('past', !this.syncing && this.currentIndex >= 0 && i < this.currentIndex);
            el.classList.toggle('next-mark', this.syncing && i === target);
        });
        const el = target != null && target >= 0 ? view.querySelector(`.ly[data-i="${target}"]`) : null;
        if (el) view.scrollTop = el.offsetTop - view.clientHeight / 2 + el.offsetHeight / 2;
        else if (!this.syncing && this.currentIndex < 0) view.scrollTop = 0;
    }

    render() {
        const view = this.$('lyricsView');
        const syncBtn = this.$('lyricsSync');
        if (syncBtn) {
            syncBtn.disabled = !(this.audio && this.lines.length);
            syncBtn.textContent = this.hasTimes() ? 'Re-sincronizar' : 'Sincronizar';
        }
        if (!this.lines.length) {
            view.innerHTML = `<p class="lyrics-empty">${this.song
                ? 'Esta canción no tiene letra todavía. Pulsa <b>Editar</b> y pégala.'
                : 'Carga una canción y pulsa <b>Editar</b> para pegar su letra. Se guarda en este navegador, asociada al archivo.'}</p>`;
            return;
        }
        const esc = (t) => t.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
        const showTimes = this.syncing;
        view.innerHTML = this.lines.map((l, i) => l.gap
            ? `<div class="ly gap" data-i="${i}"></div>`
            : `<div class="ly${l.bg ? ' bg' : ''}${l.time != null ? ' timed' : ''}" data-i="${i}">` +
              (showTimes && l.time != null ? `<span class="t">${this.fmt(l.time)}</span>` : '') + `${esc(l.text)}</div>`
        ).join('');
        if (this.syncing) {
            const total = this.textIdx().length;
            this.$('lyricsSyncInfo').innerHTML = `Línea ${Math.min(this.syncIndex + 1, total)} de ${total}: pulsa <b>Espacio</b> justo cuando empiece (Retroceso = atrás)`;
        }
        this.highlight();
    }
}
