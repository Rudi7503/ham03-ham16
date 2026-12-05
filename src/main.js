// src/main.js

import { initHamBuilderMode } from './modes/ham_builder.js';
import { initSpriteStudioMode } from './modes/sprite_studio.js';
import { initViewerMode } from './modes/viewer.js';
import { parseHamHeader, decodeHamPayload } from './core/ham_file.js';
import { buildHamVideoFile, isHamVideoBytes, parseHamVideoHeader, decodeHamVideoFrame } from './core/ham_video.js';
import { encodePaletted, packPaletted } from './core/module_paletted.js';
import { encodeHam12_16, packHam12_16 } from './core/module_ham12_16.js';
import { encodeDXT1 } from './core/module_dxt1.js';
import { resizeImage, resizeInto } from './core/resample.js';
import { testImagePixels } from './testimages.js';
import { closeErrorWindow } from './ui/error_window.js';

// Zentraler Application State
const appState = {
    originalImageData: null,
    decodedImageData: null,
    modifiedImageData: null,
    errorViewData: null,
    viewMode: "original", // 'original' | 'modified' | 'error'
    commandSource: null,  // Bild, zu dem latestCommandArray gehört (für lokalen Re-Encode)
    showModified: false,
    currentImgW: 0,
    currentImgH: 0,
    currentFormat: "HAM_32BIT_63436343",
    globalPaletteRAM: new Uint8Array(256 * 3),
    latestCommandArray: null,
    currentImgFileName: "image",
    activeMode: "builder" // Merkt sich, in welchem Tab wir sind
};

const fileImg = document.getElementById('file-img');
const fileBin = document.getElementById('file-bin');
const videoUpload = document.getElementById('video-upload');
const btnVideoPlay = document.getElementById('btn-video-play');
const btnVideoConvert = document.getElementById('btn-video-convert');
const videoFpsSelect = document.getElementById('video-fps');
const videoStatus = document.getElementById('video-status');
const appContainer = document.getElementById('app-container');

// Globaler Video-Player für Live-HAM-Vorschau & .hamv-Wiedergabe
const videoEl = document.createElement('video');
videoEl.muted = true;
videoEl.playsInline = true;
videoEl.loop = true;
videoEl.preload = 'auto';
videoEl.style.display = 'none';
document.body.appendChild(videoEl);
const videoCanvas = document.createElement('canvas');
const videoCtx = videoCanvas.getContext('2d', { willReadFrequently: true });
let videoUrl = null;
let videoEncoding = false;
let videoConverting = false;
let videoConvertCancel = false;
let loadedHamv = null;
let hamvTimer = null;
let hamvFrameIdx = 0;

function stopHamvPlayback() {
    if (hamvTimer) {
        clearInterval(hamvTimer);
        hamvTimer = null;
    }
}

function captureVideoFrame() {
    const w = videoCanvas.width || 320;
    const h = videoCanvas.height || 200;
    videoCtx.fillStyle = '#000000';
    videoCtx.fillRect(0, 0, w, h);
    videoCtx.drawImage(videoEl, 0, 0, w, h);
    return videoCtx.getImageData(0, 0, w, h);
}

function seekVideo(timeSec) {
    return new Promise((resolve) => {
        const onSeeked = () => {
            videoEl.removeEventListener('seeked', onSeeked);
            resolve();
        };
        videoEl.addEventListener('seeked', onSeeked, { once: true });
        videoEl.currentTime = timeSec;
    });
}

async function encodeSingleFramePayload(rgbaData, w, h, format, step, paletteRAM, offset) {
    if (format === 'DXT1') {
        return encodeDXT1(rgbaData, w, h);
    }
    if (format === 'HAM12' || format === 'HAM16') {
        const res = await encodeHam12_16(rgbaData, w, h, format, step, 'greedy', 'yuv_weight');
        return packHam12_16(res.commands, format);
    }
    const res = await encodePaletted(rgbaData, w, h, format, step, paletteRAM, offset, 'greedy', 'yuv_weight');
    return packPaletted(res.commands, format);
}

async function videoLoop() {
    if (videoEl.paused || videoEl.ended) return;
    if (!videoEncoding && appState.onVideoFrame && videoEl.readyState >= 2) {
        videoEncoding = true;
        const t0 = performance.now();
        await appState.onVideoFrame(captureVideoFrame());
        const ms = Math.round(performance.now() - t0);
        if (videoStatus) videoStatus.textContent = `${videoEl.currentTime.toFixed(1)}s (${ms} ms/Frame)`;
        videoEncoding = false;
    }
    requestAnimationFrame(videoLoop);
}

videoEl.addEventListener('error', () => {
    const code = videoEl.error?.code;
    const msg = `Video-Fehler (Code ${code || '?'}): Codec evtl. nicht vom Browser unterstützt (z. B. H.265 statt H.264/VP9).`;
    if (videoStatus) videoStatus.textContent = msg;
    alert(msg);
});

videoUpload?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    stopHamvPlayback();
    loadedHamv = null;
    videoEl.pause();
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    if (videoStatus) videoStatus.textContent = `Lade ${file.name}...`;
    videoUrl = URL.createObjectURL(file);
    videoEl.src = videoUrl;
    videoEl.addEventListener('loadeddata', async () => {
        const vw = videoEl.videoWidth || 320;
        const vh = videoEl.videoHeight || 200;
        const targetW = 320;
        const targetH = Math.max(16, Math.round((vh * targetW) / Math.max(1, vw)));
        videoCanvas.width = targetW;
        videoCanvas.height = targetH;
        const firstFrame = captureVideoFrame();
        applyLoadedImage(firstFrame, file.name.replace(/\.[^.]+$/, ''));
        appState.activeMode = 'builder';
        syncTabUI('builder');
        loadCurrentMode();
        if (btnVideoPlay) {
            btnVideoPlay.disabled = false;
            btnVideoPlay.textContent = '▶ Play';
        }
        if (btnVideoConvert) btnVideoConvert.disabled = false;
        if (videoStatus) videoStatus.textContent = `${file.name} (${targetW}×${targetH}, ${videoEl.duration.toFixed(1)}s)`;
        if (appState.onVideoFrame) await appState.onVideoFrame(firstFrame);
    }, { once: true });
    videoEl.load();
    e.target.value = '';
});

btnVideoPlay?.addEventListener('click', () => {
    if (loadedHamv) {
        if (hamvTimer) {
            stopHamvPlayback();
            btnVideoPlay.textContent = '▶ Play';
        } else {
            btnVideoPlay.textContent = '⏸ Pause';
            const intervalMs = Math.max(16, Math.round(1000 / (loadedHamv.fps || 15)));
            hamvTimer = setInterval(() => {
                const dec = decodeHamVideoFrame(loadedHamv, hamvFrameIdx);
                const imgData = new ImageData(new Uint8ClampedArray(dec.pixels), loadedHamv.width, loadedHamv.height);
                if (appState.onDecodedFrame) appState.onDecodedFrame(imgData);
                if (videoStatus) videoStatus.textContent = `HAMV Frame ${hamvFrameIdx + 1}/${loadedHamv.frameCount} (${loadedHamv.fps} fps)`;
                hamvFrameIdx = (hamvFrameIdx + 1) % loadedHamv.frameCount;
            }, intervalMs);
        }
        return;
    }

    if (videoEl.paused) {
        videoEl.play();
        btnVideoPlay.textContent = '⏸ Pause';
        requestAnimationFrame(videoLoop);
    } else {
        videoEl.pause();
        btnVideoPlay.textContent = '▶ Play';
    }
});

btnVideoConvert?.addEventListener('click', async () => {
    if (videoConverting) {
        videoConvertCancel = true;
        return;
    }
    if (!videoEl.src || !Number.isFinite(videoEl.duration) || videoEl.duration <= 0) {
        alert('Bitte zuerst ein Video laden.');
        return;
    }
    videoEl.pause();
    if (btnVideoPlay) btnVideoPlay.textContent = '▶ Play';

    const fps = parseInt(videoFpsSelect?.value || '15', 10) || 15;
    const totalFrames = Math.max(1, Math.floor(videoEl.duration * fps));
    const w = videoCanvas.width || 320;
    const h = videoCanvas.height || 200;
    const format = appState.currentFormat;
    const step = { r: 4, g: 4, b: 4 };
    const offset = 0;

    videoConverting = true;
    videoConvertCancel = false;
    btnVideoConvert.textContent = '⏹ Abbrechen';

    const frames = [];
    try {
        for (let i = 0; i < totalFrames; i++) {
            if (videoConvertCancel) break;
            const t = Math.min(videoEl.duration - 0.001, i / fps);
            await seekVideo(t);
            const frameImg = captureVideoFrame();
            const payload = await encodeSingleFramePayload(
                frameImg.data, w, h, format, step, appState.globalPaletteRAM, offset
            );
            frames.push(payload);
            if (videoStatus) {
                videoStatus.textContent = `Konvertiere Frame ${i + 1}/${totalFrames} (${format})...`;
            }
            // UI-Thread kurz freigeben
            await new Promise((r) => setTimeout(r, 0));
        }

        if (frames.length > 0 && !videoConvertCancel) {
            const hamvBytes = buildHamVideoFile({
                width: w,
                height: h,
                fps,
                format,
                step,
                offset,
                palette: appState.globalPaletteRAM,
                frames
            });
            const blob = new Blob([hamvBytes], { type: 'application/octet-stream' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            const base = appState.currentImgFileName || 'video';
            a.href = url;
            a.download = `${base}_${format.toLowerCase()}_${fps}fps.hamv`;
            a.click();
            URL.revokeObjectURL(url);
            const kb = (hamvBytes.length / 1024).toFixed(1);
            if (videoStatus) {
                videoStatus.textContent = `Gespeichert: ${frames.length} Frames, ${kb} KB (${format})`;
            }
        } else if (videoConvertCancel && videoStatus) {
            videoStatus.textContent = 'Konvertierung abgebrochen.';
        }
    } catch (err) {
        alert(`Fehler bei der Video-Konvertierung:\n${err.message}`);
    } finally {
        videoConverting = false;
        videoConvertCancel = false;
        btnVideoConvert.textContent = 'Video → .hamv';
    }
});

// ==========================================
// MODUS-ROUTER
// ==========================================
function loadCurrentMode() {
    appContainer.innerHTML = ""; // Container leeren

    if (appState.activeMode !== "builder") closeErrorWindow(); // Fenster gehört zum Builder

    if (appState.activeMode === "builder") {
        initHamBuilderMode(appState, appContainer);
    } else if (appState.activeMode === "sprite") {
        initSpriteStudioMode(appState, appContainer);
    } else if (appState.activeMode === "viewer") {
        initViewerMode(appState, appContainer);
    }
}

// Tab-Styling + Moduswechsel an einer Stelle
function syncTabUI(mode) {
    document.querySelectorAll('.btn-tab').forEach(b => {
        const isActive = b.getAttribute('data-mode') === mode;
        b.classList.toggle('active', isActive);
        b.style.background = isActive ? '#17a2b8' : '#444';
    });
}

function selectMode(mode) {
    appState.activeMode = mode;
    syncTabUI(mode);
    loadCurrentMode();
}

// Tab-Klicks abfangen
document.querySelectorAll('.btn-tab').forEach(btn => {
    btn.addEventListener('click', () => selectMode(btn.getAttribute('data-mode')));
});

// ==========================================
// BILD IN DEN STATE ÜBERNEHMEN (Datei & Testbilder)
// ==========================================
function applyLoadedImage(imageData, fileName) {
    appState.currentImgW = imageData.width;
    appState.currentImgH = imageData.height;
    appState.currentImgFileName = fileName;
    appState.originalImageData = imageData;
    appState.decodedImageData = null;
    appState.modifiedImageData = null;
    appState.errorViewData = null;
    appState.viewMode = "original";
    appState.commandSource = null;
    appState.showModified = false;
    appState.latestCommandArray = null;
    appState.globalPaletteRAM.fill(0); // RAM reset
    updateScaleControls();
}

// ==========================================
// GLOBALE DATEI-LOADER
// ==========================================

// 1. Neues Originalbild laden
fileImg.addEventListener('change', (e) => {
    let file = e.target.files[0]; 
    if (!file) return;
    let baseName = file.name.replace(/\.[^/.]+$/, ""); 
    
    let reader = new FileReader();
    reader.onload = function(ev) {
        let img = new Image();
        img.onload = function() {
            // Dummy Canvas zum extrahieren der Pixeldaten
            let tempCanvas = document.createElement('canvas');
            tempCanvas.width = img.width;
            tempCanvas.height = img.height;
            let ctx = tempCanvas.getContext('2d', { willReadFrequently: true });
            
            ctx.fillStyle = '#000000'; 
            ctx.fillRect(0, 0, img.width, img.height);
            ctx.drawImage(img, 0, 0);
            
            applyLoadedImage(ctx.getImageData(0, 0, img.width, img.height), baseName);
            loadCurrentMode();
        }
        img.src = ev.target.result;
    }
    reader.readAsDataURL(file);
});

// 2. Gepackte .ham Datei laden
fileBin.addEventListener('change', (e) => {
    let file = e.target.files[0];
    if (!file) return;
    let reader = new FileReader();
    
    reader.onload = function(ev) {
        let u8 = new Uint8Array(ev.target.result);

        // HAM-Video (.hamv) direkt laden & abspielbar machen
        if (isHamVideoBytes(u8)) {
            stopHamvPlayback();
            videoEl.pause();
            let hamv;
            try {
                hamv = parseHamVideoHeader(u8);
            } catch (err) {
                alert(`Diese .hamv-Datei lässt sich nicht lesen:\n${err.message}`);
                return;
            }
            loadedHamv = hamv;
            hamvFrameIdx = 0;
            appState.currentImgW = hamv.width;
            appState.currentImgH = hamv.height;
            appState.currentFormat = hamv.format;
            appState.currentImgFileName = file.name.replace(/\.[^.]+$/, '');
            appState.globalPaletteRAM.set(hamv.palette);
            appState.globalPaletteRAM[0] = 0; appState.globalPaletteRAM[1] = 0; appState.globalPaletteRAM[2] = 0;

            const dec0 = decodeHamVideoFrame(hamv, 0);
            const img0 = new ImageData(new Uint8ClampedArray(dec0.pixels), hamv.width, hamv.height);
            appState.originalImageData = img0;
            appState.decodedImageData = img0;
            appState.latestCommandArray = dec0.commands;
            appState.activeMode = 'builder';
            syncTabUI('builder');
            updateScaleControls();
            loadCurrentMode();
            if (btnVideoPlay) {
                btnVideoPlay.disabled = false;
                btnVideoPlay.textContent = '▶ Play';
            }
            if (btnVideoConvert) btnVideoConvert.disabled = true;
            if (videoStatus) {
                videoStatus.textContent = `HAMV: ${hamv.frameCount} Frames (${hamv.width}×${hamv.height}, ${hamv.fps} fps, ${hamv.format})`;
            }
            return;
        }

        // Kopf und Dekodierung liegen in src/core/ham_file.js — dieselbe Quelle
        // wie für die Referenz-Generatoren und die Tests, damit Laden und
        // Erzeugen nicht auseinanderlaufen.
        let kopf;
        try {
            kopf = parseHamHeader(u8);
        } catch (e) {
            alert(`Diese .ham-Datei lässt sich nicht lesen:\n${e.message}`);
            return;
        }

        appState.currentImgW = kopf.width;
        appState.currentImgH = kopf.height;
        appState.currentFormat = kopf.format;
        const step = kopf.step;
        const offset = kopf.offset;

        appState.globalPaletteRAM.set(kopf.palette);
        appState.globalPaletteRAM[0] = 0; appState.globalPaletteRAM[1] = 0; appState.globalPaletteRAM[2] = 0; // Slot 0 = Schwarz

        let packedData = kopf.payload;

        // Entpacken & Decodieren (DXT1 hat keine Befehlskette, siehe ham_file.js)
        let dec;
        try {
            dec = decodeHamPayload(kopf);
        } catch (e) {
            alert(`Nutzlast nicht dekodierbar (${kopf.format}):\n${e.message}`);
            return;
        }
        appState.latestCommandArray = dec.commands;
        appState.decodedImageData = new ImageData(dec.pixels, appState.currentImgW, appState.currentImgH);

        // Gepackte Daten merken, damit "Speichern" direkt nach dem Laden
        // funktioniert (vorher war latestPackedData leer und der Knopf tat nichts).
        appState.latestPackedData = packedData;
        
        // Wenn kein Originalbild da ist, erzeuge einen Dummy, damit der Builder starten kann
        if (!appState.originalImageData) {
            appState.originalImageData = new ImageData(appState.currentImgW, appState.currentImgH);
        }
        
        appState.modifiedImageData = null;
        appState.errorViewData = null;
        appState.viewMode = "original";
        appState.commandSource = null;
        appState.showModified = false;
        
        loadCurrentMode();
        updateScaleControls();
        
        // UI-Felder im Builder nachträglich synchronisieren
        setTimeout(() => {
            let fmtSelect = document.getElementById('format');
            if (fmtSelect) fmtSelect.value = appState.currentFormat;
            
            let rInp = document.getElementById('ham-step-r');
            if (rInp) {
                rInp.value = step.r;
                document.getElementById('ham-step-g').value = step.g;
                document.getElementById('ham-step-b').value = step.b;
            }
            let offInp = document.getElementById('pal-offset-input');
            if (offInp) {
                offInp.value = offset;
                // Change-Event auslösen, damit der Builder die Palette (Farbfelder +
                // Statusleiste) mit dem korrekten Offset neu rendert.
                offInp.dispatchEvent(new Event('change'));
            }
        }, 150);
    };
    reader.readAsArrayBuffer(file);
});

// ==========================================
// BILD AUF STANDARDGRÖSSEN SKALIEREN
// ==========================================

const scalePreset = document.getElementById('scale-preset');
const scaleWInput = document.getElementById('scale-w');
const scaleHInput = document.getElementById('scale-h');
const scaleMode = document.getElementById('scale-mode');
const scaleMethod = document.getElementById('scale-method');
const btnScale = document.getElementById('btn-scale');

// Hält Eingabefelder und Knopf mit dem geladenen Bild synchron.
function updateScaleControls() {
    if (!scaleWInput || !scaleHInput || !btnScale) return;
    const hasImage = !!appState.originalImageData && appState.originalImageData.width > 0;
    btnScale.disabled = !hasImage;
    if (hasImage) {
        scaleWInput.value = appState.originalImageData.width;
        scaleHInput.value = appState.originalImageData.height;
    }
}

// Skaliert das Originalbild auf die Zielgröße — seitenverhältnistreu, also
// ohne Verzerrung. »Ausfüllen« füllt den Rahmen und beschneidet den Überstand,
// »Einpassen« legt das ganze Bild hinein und lässt die Ränder schwarz.
// Danach ist das Ergebnis das neue Original, Palette und Codierung werden
// zurückgesetzt.
//
// Skaliert wird mit src/core/resample.js statt mit canvas.drawImage: die
// Canvas-Filter sind nicht spezifiziert und je nach Browser unterschiedlich,
// außerdem nicht prüfbar. Die Verfahren dort sind gemessen (test_resize.mjs).
function scaleOriginalImage(targetW, targetH) {
    const src = appState.originalImageData;
    if (!src || !src.width || !src.height) { alert('Bitte zuerst ein Bild laden.'); return; }
    if (!Number.isFinite(targetW) || !Number.isFinite(targetH) || targetW < 1 || targetH < 1) {
        alert('Breite und Höhe müssen ganze Zahlen größer als 0 sein.');
        return;
    }
    if (targetW > 8192 || targetH > 8192) { alert('Maximal 8192 Pixel je Seite.'); return; }

    const method = scaleMethod ? scaleMethod.value : 'lanczos';
    const mode = scaleMode ? scaleMode.value : 'fill';

    let pixels, hinweis;
    if (mode === 'stretch') {
        // x und y unabhaengig: das ganze Bild auf die Zielgroesse, kein Beschnitt
        pixels = resizeImage(src.data, src.width, src.height, targetW, targetH, method);
        hinweis = `x/y getrennt skaliert (${(targetW / src.width).toFixed(3)} / ${(targetH / src.height).toFixed(3)}), kein Beschnitt`;
    } else {
        const res = resizeInto(src.data, src.width, src.height, targetW, targetH, method, mode);
        pixels = res.pixels;
        hinweis = mode === 'fit'
            ? `Bild ${res.innerW}x${res.innerH} mittig, Ränder schwarz`
            : `Bild ${res.innerW}x${res.innerH} mittig, Überstand beschnitten`;
    }

    const from = `${src.width}x${src.height}`;
    applyLoadedImage(new ImageData(pixels, targetW, targetH), appState.currentImgFileName);
    loadCurrentMode();
    console.log(`Bild skaliert (${method}, ${mode}): ${from} -> ${targetW}x${targetH} | ${hinweis}`);
}

if (scalePreset && scaleWInput && scaleHInput && btnScale) {
    scalePreset.addEventListener('change', () => {
        const m = /^(\d+)x(\d+)$/.exec(scalePreset.value || '');
        if (m) { scaleWInput.value = m[1]; scaleHInput.value = m[2]; }
    });
    btnScale.addEventListener('click', () => {
        scaleOriginalImage(parseInt(scaleWInput.value, 10), parseInt(scaleHInput.value, 10));
    });
    for (const el of [scaleWInput, scaleHInput]) {
        el.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter') {
                ev.preventDefault();
                scaleOriginalImage(parseInt(scaleWInput.value, 10), parseInt(scaleHInput.value, 10));
            }
        });
    }
    updateScaleControls();
}

// ==========================================
// TESTBILDER (prozedural erzeugt)
// ==========================================
const testimgOverlay = document.getElementById('testimg-overlay');
let testImgType = null;

function openTestImageMenu() {
    testImgType = null;
    // Auswahl zurücksetzen
    document.querySelectorAll('#testimg-type-row button').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('#testimg-size-row button').forEach(b => b.classList.remove('active'));
    document.getElementById('testimg-size-title').style.display = 'none';
    document.getElementById('testimg-size-row').style.display = 'none';
    testimgOverlay.style.display = 'flex';
}

function closeTestImageMenu() {
    testimgOverlay.style.display = 'none';
}

document.getElementById('btn-test-images')?.addEventListener('click', openTestImageMenu);
document.getElementById('testimg-cancel')?.addEventListener('click', closeTestImageMenu);
testimgOverlay?.addEventListener('click', (e) => { if (e.target === testimgOverlay) closeTestImageMenu(); });

// Stil wählen → Größen-Auswahl einblenden
document.querySelectorAll('#testimg-type-row button').forEach(btn => {
    btn.addEventListener('click', () => {
        testImgType = btn.dataset.type;
        document.querySelectorAll('#testimg-type-row button').forEach(b => b.classList.toggle('active', b === btn));
        document.getElementById('testimg-size-title').style.display = 'block';
        document.getElementById('testimg-size-row').style.display = 'flex';
    });
});

// Größe wählen → Bild erzeugen und als neues Original im Builder laden
document.querySelectorAll('#testimg-size-row button').forEach(btn => {
    btn.addEventListener('click', () => {
        if (!testImgType) return;
        const size = parseInt(btn.dataset.size, 10);
        const pixels = testImagePixels(testImgType, size);
        const imageData = new ImageData(pixels, size, size);
        closeTestImageMenu();
        applyLoadedImage(imageData, `${testImgType}-${size}px`);
        selectMode('builder'); // Testbilder sind für den Builder gedacht
    });
});

// App-Start: Zeigt initial den "Bitte Bild laden"-Screen
loadCurrentMode();
