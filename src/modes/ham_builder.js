// src/modes/ham_builder.js

import { HAM_CONFIGS, slotsPerBankOf } from '../codecs/configs.js';
import { rgbToHex, hexToRgb } from '../codecs/utils.js';
import { encodePaletted, decodePaletted, packPaletted, describeCommand, formatSupportsRowAnchors, formatHasAnchors } from '../core/module_paletted.js';
import { buildHamFile } from '../core/ham_file.js';
import { encodeHam12_16, decodeHam12_16, packHam12_16 } from '../core/module_ham12_16.js';
import { debugRoundtripHam12_16, debugRoundtripPaletted } from '../core/debugger.js';
import { computeDetailedAnalysis, errorBins } from '../core/analysis.js';
import { generateSmartTarget, applySnapFromOriginal, buildErrorMap, getRasterInfo } from '../core/smart_target.js';
import { setZoomMode, centerOnCoordinate, setupCanvasEvents, setZoomScale, setPickEnabled } from '../ui/canvas-view.js';
import { encodeDXT1, decodeDXT1 } from '../core/module_dxt1.js';
import { initPaletteBuilderUI } from '../ui/palette_builder.js';
import { initErrorWindow } from '../ui/error_window.js';

let lockedSlots = new Set();
let optRegion = { x: 0, y: 0, width: 0, height: 0 };
let isRegionModeActive = false;
let isDrawingRegion = false;
let startX = 0, startY = 0;

function updateProgress(phase, current, total) {
    let pBar = document.getElementById('progress');
    let sText = document.getElementById('status-text');
    let pct = total > 0 ? Math.floor((current / total) * 100) : 0;
    if (pBar) pBar.value = pct;
    if (sText) sText.innerText = `${phase}: ${pct}%`;
}

// Statuszeile "Größe: … | Modus: … | Anker: … | Turbo: …"
function refreshStatusText(appState) {
    let el = document.getElementById('img-dim-text');
    if (!el) return;
    let txt = `Größe: ${appState.currentImgW}x${appState.currentImgH} px | Modus: ${appState.currentFormat}`;
    const cmds = appState.latestCommandArray;
    if (cmds && cmds.length > 0) {
        let anchors = 0, turbo = 0;
        for (let i = 0; i < cmds.length; i++) {
            const c = cmds[i];
            if (c.isAnchor) anchors++;
            else if (c.isTurbo) turbo++;
        }
        txt += ` | Anker: ${anchors} | Turbo: ${turbo}`;
    }
    el.innerText = txt;
}

function generateTop10Html(top10Array) {
    return top10Array.length > 0 ? top10Array.map((e, idx) => {
        let sollR = e.r1, sollG = e.g1, sollB = e.b1;
        let istR = e.r2, istG = e.g2, istB = e.b2;
        let formattedMse = Math.round(e.mse).toLocaleString('de-DE');
        let typeBadge = e.sortType ? `<span style="font-size:9px; background:#222; padding:2px 4px; border-radius:3px; color:#aaa; margin-right:4px; border:1px solid #444;">${e.sortType}</span>` : '';
        return `
        <div class="top10-cluster-item" data-r="${sollR}" data-g="${sollG}" data-b="${sollB}" data-x="${e.x}" data-y="${e.y}" style="font-size:10px; margin-bottom:3px; padding:4px 6px; background:#111; border-radius:3px; border:1px solid #333; cursor:pointer; display:flex; align-items:center; justify-content:space-between;" title="Klicken zum Zentrieren & Zuweisen">
            <div style="display:flex; align-items:center; gap:6px; pointer-events:none;">
                <span style="color:#888; font-weight:bold; width:15px;">#${idx+1}</span>
                ${typeBadge}
                <div style="width:12px; height:12px; background:rgb(${istR},${istG},${istB}); border:1px solid #668; border-radius:2px;" title="Ist (Decodiert)"></div>
                <span>➡</span>
                <div style="width:12px; height:12px; background:rgb(${sollR},${sollG},${sollB}); border:1px solid #688; border-radius:2px;" title="Soll (Original)"></div>
            </div>
            <div style="display:flex; align-items:center; gap:6px; pointer-events:none;">
                <span style="color:#4dabf7;">X:${e.x} Y:${e.y}</span>
                <span style="color:#ff6b6b; font-weight:bold;">MSE: ${formattedMse}</span>
            </div>
        </div>`;
    }).join('') : '<div style="font-size:11px; color:#aaa; padding:10px;">Keine Abweichungen gefunden.</div>';
}

function generateHistogramHtml(histArray) {
    return histArray.length > 0 ? histArray.map((e, idx) => `
        <div class="hist-color-item" data-r="${e.r}" data-g="${e.g}" data-b="${e.b}" style="font-size:10px; margin-bottom:3px; display:flex; align-items:center; justify-content:space-between; padding:3px 6px; background:#181a1c; border-radius:3px; border:1px solid #333; cursor:pointer;">
            <div style="display:flex; align-items:center; gap:6px; pointer-events:none;">
                <span style="color:#888; width:15px; font-weight:bold;">#${idx+1}</span>
                <div style="width:12px; height:12px; background:rgb(${e.r},${e.g},${e.b}); border:1px solid #888; border-radius:2px;"></div>
                <span style="color:#ccc;">RGB(${e.r},${e.g},${e.b})</span>
            </div>
            <span style="color:#4dabf7; font-weight:bold; pointer-events:none;">${e.count}x</span>
        </div>
    `).join('') : '<div style="font-size:11px; color:#aaa; padding:10px;">Keine Daten.</div>';
}

export function initHamBuilderMode(appState, containerEl) {
    if (!appState.originalImageData) {
        containerEl.innerHTML = `<div style="color:#aaa; padding:20px; font-family:sans-serif;">Bitte zuerst oben ein Bild laden.</div>`;
        return;
    }

    // 1. UI INJIZIEREN
    containerEl.innerHTML = `
        <style>
            #top-bar { background-color: #1e2124; padding: 12px 20px; box-shadow: 0 4px 10px rgba(0,0,0,0.3); display: flex; flex-wrap: wrap; gap: 10px; align-items: center; z-index: 10; border-bottom: 2px solid #444; }
            .control-group { display: flex; align-items: center; gap: 5px; }
            label { font-weight: bold; font-size: 11px; color: #ccc; }
            select, input[type="range"], input[type="number"] { padding: 4px; border-radius: 4px; font-size: 11px; background: #fff; color: #000; }
            input[type="number"] { width: 45px; text-align: center; }
            button, .btn-label { padding: 6px 10px; font-size: 12px; font-weight: bold; border: none; border-radius: 4px; cursor: pointer; transition: background 0.2s; display: inline-block; box-sizing: border-box; }
            #btn-encode { background-color: #28a745; color: white; } #btn-encode:hover { background-color: #218838; }
            #btn-save { background-color: #ffc107; color: black; } #btn-save:hover { background-color: #e0a800; }
            #btn-debug-roundtrip { background-color: #dc3545; color: white; } #btn-debug-roundtrip:hover { background-color: #c82333; }
            #btn-builder { background-color: #17a2b8; color: white; } #btn-builder:hover { background-color: #138496; }
            #btn-reset-palette { background-color: #6c757d; color: white; padding: 4px 8px; font-size: 11px; } #btn-reset-palette:hover { background-color: #5a6268; }
            #btn-auto-step { background-color: #e83e8c; color: white; padding: 4px 6px; font-size: 11px; } #btn-auto-step:hover { background-color: #d63384; }
            #btn-analysis { background-color: #6f42c1; color: white; } #btn-analysis:hover { background-color: #5a32a3; }
            #btn-encode:disabled, #btn-save:disabled, #btn-builder:disabled, #btn-analysis:disabled, #btn-debug-roundtrip:disabled { background-color: #555; cursor: not-allowed; color: #888; }
            .btn-zoom { background-color: #6c757d; color: white; } .btn-zoom.active { background-color: #17a2b8; }
            .target-sw { background-color: #333; color: #aaa; padding: 5px 10px; font-size: 12px; font-weight: bold; border: none; border-radius: 0; cursor: pointer; }
            .target-sw.active { background-color: #17a2b8; color: #fff; }
            .target-sw:disabled { background-color: #222; color: #555; cursor: not-allowed; }
            #btn-modify-image { background-color: #e83e8c; color: white; } #btn-modify-image:hover:not(:disabled) { background-color: #d63384; }
            #btn-replace-original { background-color: #fd7e14; color: white; padding: 4px 8px; font-size: 11px; } #btn-replace-original:hover:not(:disabled) { background-color: #e96b02; }
            #btn-modify-image:disabled, #btn-replace-original:disabled { background-color: #555; color: #888; cursor: not-allowed; }
            #palette-box { display: flex; background: #111; padding: 3px 6px; border-radius: 4px; border: 1px solid #444; align-items: center; gap: 6px; }
            #palette-pickers-container { display: flex; gap: 2px; flex-wrap: wrap; max-width: 260px; max-height: 120px; overflow-y: auto; }
            .palette-picker { width: 18px; height: 18px; border: none; cursor: pointer; padding: 0; background: none; }
            .status-container { display: flex; flex-direction: column; gap: 3px; flex: 1; min-width: 260px; border-left: 2px solid #555; padding-left: 10px; }
            progress { width: 100%; height: 6px; } 
            .status-row { display: flex; justify-content: space-between; font-size: 11px; color: #aaa; }
            #image-area { display: flex; flex: 1; overflow: hidden; background-color: #000; }
            .view-pane { flex: 1; position: relative; overflow: hidden; cursor: crosshair; }
            .view-pane.panning { cursor: grabbing; }
            .view-pane canvas { image-rendering: pixelated; } /* Zoom = harte 1:1-Pixelblöcke, keine Interpolation */
            #pane-left { border-right: 2px solid #444; }
            .pane-label { position: absolute; top: 10px; left: 10px; background: rgba(0,0,0,0.7); padding: 5px 10px; border-radius: 4px; font-weight: bold; font-size: 12px; z-index: 100; pointer-events: none; }
            .divider { width: 2px; height: 25px; background-color: #555; margin: 0 2px; }

            /* Modals & Tabellen */
            .modal-overlay { display: none; position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: transparent; pointer-events: none; z-index: 1000; }
            .modal-content { background: #1e2124; padding: 20px; border-radius: 8px; width: 750px; max-height: 90vh; overflow-y: auto; color: white; border: 1px solid #444; pointer-events: auto; position: absolute; top: 80px; left: 100px; box-shadow: 0 10px 30px rgba(0,0,0,0.5); cursor: default; }
            .modal-content h3 { margin-top: 0; user-select: none; }
            .builder-slot { width:20px; height:20px; border:1px solid #444; border-radius:3px; cursor:pointer; display:inline-flex; align-items:center; justify-content:center; font-size:9px; font-weight:bold; }
            table.analysis-table { width: 100%; border-collapse: collapse; font-size: 11px; margin-top: 10px; }
            table.analysis-table th, table.analysis-table td { border: 1px solid #444; padding: 4px 6px; text-align: center; }
            table.analysis-table th { background: #2b2f33; }
        </style>
        
        <div style="display:flex; flex-direction:column; width:100%; height:100%;">
            <!-- Builder Toolbar -->
            <div id="top-bar">
                <div class="control-group">
                    <button id="btn-encode">2. Codieren</button>
                    <button id="btn-save" disabled>3. Speichern</button>
                    <button id="btn-debug-roundtrip" title="Codiere, Packe, Entpacke und vergleiche die Befehle">4. Debug Vergleichen</button>
                </div>
                
                <div class="divider"></div>
                <div class="control-group">
                    <label>Farboptimierung:</label>
                    <button id="btn-draw-region" title="Rechteck auf dem Bild ziehen">Ausschnitt wählen</button>
                    <button id="btn-reset-region" title="Wieder das ganze Bild nutzen">Ganzes Bild</button>
                    <div id="region-info" style="font-size: 0.85em; color: #888; margin-top: 5px;">Bereich: Ganzes Bild</div>
                </div>

                <div class="divider"></div>
                <div class="control-group">
                    <label>Format:</label>
                    <select id="format">
                        <optgroup label="Gemischte 32-Bit-Formate">
                        <option value="HAM_32BIT_44444444">HAM 32-Bit 44444444 (4/4/4/4/4/4/4/4)  4.0 Bit/pixel</option>
                        <option value="HAM_32BIT_53535353">HAM 32-Bit 53535353 (5/3/5/3/5/3/5/3)  4.0 Bit/pixel</option>
                        <option value="HAM_32BIT_63436343" selected>HAM 32-Bit 63436343 (6/3/4/3/6/3/4/3)  4.0 Bit/pixel</option>
                        <option value="HAM_32BIT_6446444">HAM 32-Bit 6446444  (6/4/4/6/4/4/4)   4.6 Bit/pixel</option>
                        <option value="HAM_32BIT_5454545">HAM 32-Bit 5454545  (5/4/5/4/5/4/5)    4.6 Bit/pixel</option>
                        <option value="HAM_32BIT_6454544">HAM 32-Bit 6454544  (6/4/5/4/5/4/4)    4.6 Bit/pixel</option>
                        <option value="HAM_32BIT_655655">HAM 32-Bit 655655   (6/5/5/6/5/5)      5.3 Bit/pixel</option>
                        <option value="HAM_32BIT_844844">HAM 32-Bit 844844   (8/4/4/8/4/4)      5.3 Bit/pixel</option>
                        <option value="HAM_32BIT_846554">HAM 32-Bit 846554   (8/4/6/5/5/4)      5.3 Bit/pixel</option>
                        <option value="HAM_32BIT_646565">HAM 32-Bit 646565   (6/4/6/5/6/5)      5.3 Bit/pixel</option>
                        <option value="HAM_32BIT_86666">HAM 32-Bit 86666    (8/6/6/6/6)        6.4 Bit/pixel</option>
                        <option value="HAM_32BIT_85865">HAM 32-Bit 85865    (8/5/8/6/5)        6.4 Bit/pixel</option>
                        <option value="HAM_32BIT_12_5555">HAM 32-Bit 12_5555  (12/5/5/5/5)      6.4 Bit/pixel</option>
                        <option value="HAM_32BIT_12_686">HAM 32-Bit 12_686   (12/6/8/6)        8.0 Bit/pixel</option>
                        <option value="HAM_32BIT_8888">HAM 32-Bit 8888     (8/8/8/8)          8.0 Bit/pixel</option>
                        </optgroup>
                        <optgroup label="Reine HAM-Modi (jeder Bildpunkt dasselbe Format)">
                        <option value="HAM03">HAM03  3 Bit · 4 Slots · kein Turbo</option>
                        <option value="HAM04">HAM04  4 Bit · 8 Slots · kein Turbo</option>
                        <option value="HAM05">HAM05  5 Bit · 16 Slots · Turbo</option>
                        <option value="HAM06">HAM06  6 Bit · 32 Slots · Turbo</option>
                        <option value="HAM08">HAM08  8 Bit · 128 Slots · Turbo</option>
                        </optgroup>
                        <optgroup label="Reine HAM-Delta-Modi (Neu / Palettenlos)">
                        <option value="HAM04_DELTA">HAM04_DELTA  4 Bit · reines Delta (1x/4x Turbo)</option>
                        <option value="HAM_32BIT_44444444_DELTA">HAM 32-Bit 44444444_DELTA (8×4d) 4.0 Bit/pixel</option>
                        <option value="HAM_256BIT_12_61x4_DELTA">HAM 256-Bit 12_61x4_DELTA (12 + 61×4d) 4.13 Bit/pixel</option>
                        <option value="HAM_256BIT_12_inter_5_4_DELTA">HAM 256-Bit 12_inter_5_4_DELTA (12 + 5d/4d Mix) 4.92 Bit/pixel</option>
                        <option value="HAM05_DELTA">HAM05_DELTA  5 Bit · reines Delta (4x/16x Turbo) · 2-Bit Grün</option>
                        <option value="HAM_256BIT_12_48x5_4_DELTA">HAM 256-Bit 12_48x5_4_DELTA (12 + 48×5d + 4d) 5.12 Bit/pixel</option>
                        <option value="HAM_256BIT_12_8_46x5_6_DELTA">HAM 256-Bit 12_8_46x5_6_DELTA (12 + 8d + 46×5d + 6d) 5.22 Bit/pixel</option>
                        <option value="HAM_256BIT_12_14x5_29x6_DELTA">HAM 256-Bit 12_14x5_29x6_DELTA (12 + 14×5d + 29×6d) 5.82 Bit/pixel</option>
                        <option value="HAM_32BIT_12_44444_DELTA">HAM 32-Bit 12_44444_DELTA (12/4d×5) 5.33 Bit/pixel</option>
                        <option value="HAM_32BIT_12_4646_DELTA">HAM 32-Bit 12_4646_DELTA (12/4d/6d/4d/6d) 6.40 Bit/pixel</option>
                        <option value="HAM06_DELTA">HAM06_DELTA  6 Bit · 4-Stufen Turboturbo (1x/4x/8x/16x) · 2-Bit Grün</option>
                        <option value="HAM_256BIT_12_40x6_4_DELTA">HAM 256-Bit 12_40x6_4_DELTA (12 + 40×6d + 4d) 6.10 Bit/pixel</option>
                        <option value="HAM_32BIT_12_5555_DELTA">HAM 32-Bit 12_5555_DELTA (12/5d/5d/5d/5d) 6.4 Bit/pixel</option>
                        <option value="HAM08_DELTA">HAM08_DELTA  8 Bit · 4-Stufen Turboturbo (1x/4x/8x/16x) · 2-Bit RGB</option>
                        <option value="HAM_32BIT_HAM08_DELTA">HAM 32-Bit HAM08_DELTA (8d/8d/8d/8d) 8.0 Bit/pixel</option>
                        <option value="HAM_32BIT_12_686_DELTA">HAM 32-Bit 12_686_DELTA (12/6d/8d/6d) 8.0 Bit/pixel</option>
                        <option value="HAM_32BIT_12_866_DELTA">HAM 32-Bit 12_866_DELTA (12/8d/6d/6d) 8.0 Bit/pixel</option>
                        </optgroup>
                        <optgroup label="Andere Codecs">
                        <option value="HAM12">HAM12</option>
                        <option value="HAM16">HAM16</option>
                        <option value="DXT1">DXT1 (4.0 Bit/px, 4x4 Blocks)</option>
                        </optgroup>
                    </select>
                </div>

                <div class="control-group">
                    <label>Strategie:</label>
                    <select id="encode-strategy">
                        <option value="greedy" selected>Greedy (Schnell)</option>
                        <option value="lookahead_chunk">Chunk-Lookahead (Branch & Bound)</option>
                        <option value="anchor_only">Nur Anker</option>
                        <option value="delta_only">Nur Delta</option>
                    </select>
                </div>
                
                <div class="control-group" id="smart-target-group" style="background:#111; padding:2px 8px; border-radius:4px; border:1px solid #007bff;">
                    <label style="color:#4dabf7;">Smart Target:</label>
                    <button id="btn-modify-image" title="Modifiziert das ORIGINAL: harte Kanten werden auf Pixelpositionen mit vielen Palettenplätzen verschoben, der hochfrequente Rest wird per Wavelet gedämpft. Danach »2. Codieren« drücken.">Originalbild modifizieren</button>
                    <div id="target-switch" style="display:inline-flex; border:1px solid #444; border-radius:4px; overflow:hidden;">
                        <button id="sw-original" class="target-sw active" title="Linke Anzeige: Originalbild">Original</button>
                        <button id="sw-modified" class="target-sw" disabled title="Linke Anzeige: modifiziertes Bild">Modifiziert</button>
                        <button id="sw-error" class="target-sw" disabled title="Linke Anzeige: Fehlerbild = |Original − Decodiert| je Kanal. Ein roter Saum heißt z. B., dass Rot daneben liegt.">Fehlerbild</button>
                    </div>
                    <button id="btn-error-window" title="Verschiebbares Fenster mit Fehlerbild, Zoom, Ausschnitt, Fehler-Navigation und lokaler Korrektur. Eigene »Max. Abweichung« (0–255, größter Kanalabstand) filtert nur Anzeige und Springliste.">Fehler-Fenster</button>
                    <button id="btn-next-error" title="Zum nächstgrößten Fehler springen (öffnet das Fehler-Fenster).">Nächst größter Fehler</button>
                    <button id="btn-replace-original" disabled title="Modifiziertes Bild als neues Original übernehmen — nur nötig, wenn du mehrfach hintereinander modifizieren willst.">Mod. übernehmen</button>
                    <label style="color:#adb5bd;" title="Einheit: Summe r+g+b (0–765). Pixel darunter werden exakt zu (0,0,0); Palettenplatz 0 ist immer Schwarz. 0 = aus.">Schwarz-Snap:</label>
                    <input type="number" id="snap-black" min="0" max="765" value="0" style="width:48px;" title="Einheit: Summe r+g+b (0–765). Beispiel 20: alle Pixel mit r+g+b &lt; 20 werden exakt (0,0,0). 0 = aus.">
                    <label style="color:#adb5bd;" title="Einheit: Summe der Abstände zu 255, also (255−r)+(255−g)+(255−b), Bereich 0–765. Pixel darunter werden exakt (255,255,255). 0 = aus.">Weiß-Snap:</label>
                    <input type="number" id="snap-white" min="0" max="765" value="0" style="width:48px;" title="Einheit: Summe der Abstände zu 255 (0–765). Beispiel 20: alle Pixel, deren drei Abstände zusammen &lt; 20 sind, werden exakt (255,255,255). 0 = aus.">
                    <button id="btn-snap-transfer" title="Setzt dunkle/helle Pixel exakt auf 0 bzw. 255. Achtung: erzeugt das modifizierte Bild NEU als Original + Snap — eine vorherige Modifikation wird dabei verworfen.">Snap → modifiziert</button>
                    <label id="st-threshold-label" style="color:#adb5bd;" title="Nur Artefakte ab dieser Schwelle werden bearbeitet. 0 = es wird nichts verändert.">Schwelle:</label>
                    <input type="number" id="st-threshold" min="0" max="4095" value="0" style="width:56px;" title="Nur Artefakte ab dieser Schwelle werden bearbeitet. 0 = es wird nichts verändert.">
                    <label id="st-anchor-tol-label" style="color:#adb5bd;" title="Ankerfarben-Toleranz in RGB-Abstand (0–255).">Anker:</label>
                    <input type="number" id="st-anchor-tol" min="0" max="255" value="24" style="width:48px;" title="Ankerfarben-Toleranz in RGB-Abstand (0–255).">
                </div>
                
                <div class="control-group">
                    <label>Metrik:</label>
                    <select id="encode-metric">
                        <option value="oklab">Oklab (Perzeptuell Perfekt)</option>
                        <option value="redmean">Redmean (Schnell & Wahrnehmung)</option>
                        <option value="yuv_weight_heavy">YUV (Gewichtet Stark)</option>
                        <option value="yuv_weight" selected>YUV (Gewichtet)</option>
                        <option value="yuv">YUV (Standard)</option>
                        <option value="rgb">RGB</option>
                        <option value="rgb_ABS">RGB (ABS)</option>
                    </select>
                </div>

                <div class="control-group">
                    <label for="row-anchors" style="cursor:pointer;" title="Erzwingt einen Anker am Anfang JEDER Zeile. Dann ist jede Zeile unabhängig dekodierbar — nötig, wenn die Hardware Zeilen überspringen soll (Interlace) und keinen Zeilen-/Bildpuffer hat. Kostet KEINE Bytes (feste Bitrate), aber Bildqualität an den Zeilenanfängen: gemessen bei 640×512 HAM03 +22,7 %, HAM04 +0,6 %, HAM05 +0,4 %, HAM06 +0,08 %, HAM08 +0,04 % (MSE). Ohne Haken erbt jede Zeile den Farbzustand der Vorderzeile.">Zeilenanker:</label>
                    <input type="checkbox" id="row-anchors" title="Anker am Anfang jeder Zeile erzwingen (für Zeilensprung/Interlace ohne Puffer)">
                </div>

                <div id="palette-box">
                    <label title="Startindex im 256er RAM (0-255)">Offset:</label>
                    <input type="number" id="pal-offset-input" min="0" max="255" value="0" style="width:40px;">
                    <div id="palette-pickers-container"></div>
                    <button id="btn-builder">Build Set</button>
                    <button id="btn-reset-palette" title="Alle ungesperrten Farben der Bank auf Schwarz (0,0,0) zurücksetzen">Reset</button>
                </div>

                <div class="divider"></div>
                <div class="control-group">
                    <button id="btn-zoom-fit" class="btn-zoom active">Fit</button>
                    <button id="btn-zoom-1x" class="btn-zoom">1x</button>
                    <button id="btn-zoom-2x" class="btn-zoom">2x</button>
                    <button id="btn-zoom-4x" class="btn-zoom">4x</button>
                    <button id="btn-zoom-8x" class="btn-zoom">8x</button>
                    <button id="btn-zoom-16x" class="btn-zoom">16x</button>
                    <button id="btn-zoom-32x" class="btn-zoom">32x</button>
                    <button id="btn-zoom-64x" class="btn-zoom">64x</button>
                </div>
                
                <div class="control-group">
                    <button id="btn-analysis">Fehler-Analyse</button>
                </div>

                <div class="status-container">
                    <div class="status-row">
                        <span id="img-dim-text">Größe: - | Farben: - | Modus: -</span>
                        <span id="mouse-pos-text">X: - | Y: - | Px: -</span>
                    </div>
                    <progress id="progress" value="0" max="100"></progress>
                    <div class="status-row"><span id="status-text">Warte auf Bild...</span></div>
                </div>
            </div>

            <!-- Image Area -->
            <div id="image-area">
                <div class="view-pane" id="pane-left"><div class="pane-label" id="source-label">ORIGINAL</div><canvas id="canvas-original"></canvas></div>
                <div class="view-pane" id="pane-right"><div class="pane-label" id="decoded-label">DEKODIERT</div><canvas id="canvas-decoded"></canvas></div>
            </div>
        </div>

        <!-- Fehler-Analyse Modal -->
        <div id="analysis-modal" class="modal-overlay">
           <div class="modal-content" style="width: 850px;">
              <h3>Fehler- & Histogramm-Analyse</h3>
              <div id="analysis-mse-summary" style="background:#16181a; border:1px solid #444; border-radius:4px; padding:8px 10px; font-size:12px; line-height:1.6; margin-bottom:10px;"></div>
               <h4 style="margin:10px 0 5px 0; color:#ffc107;">Gesamtbild: Top 10 Max MSE Abweichungen</h4>
              <div id="analysis-top5" style="background:#111; padding:8px; border-radius:4px; font-size:12px; max-height:200px; overflow-y:auto;"></div>
              
              <h4 style="margin:15px 0 5px 0; color:#4dabf7;">Fehler-Histogramm (Gesamtbild)</h4>
              <div style="max-height: 300px; overflow-y: auto;">
                  <table class="analysis-table">
                      <thead><tr><th>Intervall</th><th>RGB MSE Count</th><th>RGB %</th><th>Metrik MSE Count</th><th>Metrik %</th></tr></thead>
                      <tbody id="analysis-histogram-body"></tbody>
                  </table>
              </div>
              <div style="margin-top:20px; text-align:right;"><button id="btn-analysis-close" style="background:#555; color:#fff; padding:5px 10px;">Schließen</button></div>
           </div>
        </div>

        <!-- Builder Modal -->
        <div id="builder-modal" class="modal-overlay">
           <div class="modal-content" style="width: 900px;">
              <h3>Optimierer ab <span id="b-bank-title" style="color:#4dabf7;">Offset 0</span> (<span id="b-fmt"></span>)</h3>
              <div id="builder-status" style="color:#aaa; font-size:13px;">Initialisiere...</div>
              <div style="font-size:11px; color:#aaa; margin-top:6px;">Klicke auf einen Slot, um die Farbe direkt zu wählen:</div>
              <div id="builder-palette-preview" style="display:flex; flex-wrap:wrap; gap:3px; margin:6px 0; background:#000; padding:6px; border-radius:4px; max-height:75px; overflow-y:auto;"></div>

              <div style="display:flex; gap:15px; margin-top:12px;">
                  <div style="flex:2; display:flex; flex-direction:column;">
                      <h4 style="margin:0 0 6px 0; color:#ff6b6b; font-size:13px;">Top 10 Fehler (Nach Bit-Tiefe separiert)</h4>
                      <div id="builder-mse-list" style="display:flex; gap:10px; overflow-x:auto; padding-bottom:5px;"></div>
                  </div>
                  <div style="flex:1; display:flex; flex-direction:column;">
                      <h4 style="margin:0 0 6px 0; color:#4dabf7; font-size:13px;">Top 10 Bild-Histogramm</h4>
                      <div id="builder-hist-list"></div>
                  </div>
              </div>
              
              <div style="margin-top:15px; display:flex; justify-content:space-between; align-items:center;">
                  <button id="btn-builder-cancel" style="background:#555; color:#fff; padding:5px 10px;">Schließen / Übernehmen</button>
                  <div style="display:flex; align-items:center; gap:8px;">
                      <button id="btn-sort-slots" style="background:#17a2b8; color:#fff; padding:5px 10px;">Slots sortieren</button>
                      <button id="btn-refine-slots" style="background:#6f42c1; color:#fff; padding:5px 10px;">Manuell nachoptimieren</button>
                      <button id="btn-builder-auto" style="background:#28a745; color:#fff; padding:5px 10px;">Auto-Füllen</button>
                  </div>
              </div>
           </div>
        </div>
    `;

    // 2. CANVAS SETUP & BILD RENDERN
    const canvasOrig = document.getElementById('canvas-original');
    const canvasDec = document.getElementById('canvas-decoded');
    const ctxOrig = canvasOrig.getContext('2d');
    const ctxDec = canvasDec.getContext('2d');
    let errorWindow = null; // wird unten initialisiert (Fehlerbild-Fenster)
    let encodeWarnings = []; // Warnungen des Encoders aus dem letzten Lauf

    // Aktuell angezeigte Quelle bestimmen: Original, Smart Target oder Fehlerbild.
    // appState.viewMode: 'original' | 'modified' | 'error'
    function getViewMode() {
        return appState.viewMode || (appState.showModified ? 'modified' : 'original');
    }
    function getShownSourceImageData() {
        const mode = getViewMode();
        if (mode === 'error' && appState.errorViewData) return appState.errorViewData;
        if (mode === 'modified' && appState.modifiedImageData) return appState.modifiedImageData;
        return appState.originalImageData;
    }
    function getShownSourceData() {
        const img = getShownSourceImageData();
        return img ? img.data : null;
    }
    // Encodiert wird NIE das Fehlerbild: dort das modifizierte (sonst Original-)Bild.
    function getEncodeSourceImageData() {
        if (getViewMode() === 'error') {
            return appState.modifiedImageData || appState.originalImageData;
        }
        return getShownSourceImageData();
    }
    function renderSourcePane() {
        const data = getShownSourceImageData();
        if (data) ctxOrig.putImageData(data, 0, 0);
        updateToggleUI();
    }
    function updateToggleUI() {
        const hasMod = !!appState.modifiedImageData;
        const hasErr = !!appState.errorViewData;
        const mode = getViewMode();
        const isMod = mode === 'modified' && hasMod;
        const isErr = mode === 'error' && hasErr;
        const isOrig = !isMod && !isErr;
        const swOrig = document.getElementById('sw-original');
        const swMod = document.getElementById('sw-modified');
        const swErr = document.getElementById('sw-error');
        const btnRep = document.getElementById('btn-replace-original');
        const btnSnap = document.getElementById('btn-snap-transfer');
        const lbl = document.getElementById('source-label');
        if (swOrig) swOrig.classList.toggle('active', isOrig);
        if (swMod) { swMod.classList.toggle('active', isMod); swMod.disabled = !hasMod; }
        if (swErr) { swErr.classList.toggle('active', isErr); swErr.disabled = !hasErr; }
        if (btnRep) btnRep.disabled = !hasMod;
        if (btnSnap) btnSnap.disabled = !appState.originalImageData;
        if (lbl) lbl.innerText = isErr ? 'FEHLERBILD' : (isMod ? 'SMART TARGET' : 'ORIGINAL');
    }

    canvasOrig.width = appState.currentImgW; canvasOrig.height = appState.currentImgH;
    canvasDec.width = appState.currentImgW; canvasDec.height = appState.currentImgH;
    renderSourcePane();

    if (appState.decodedImageData) {
        ctxDec.putImageData(appState.decodedImageData, 0, 0);
    }
    
    refreshStatusText(appState);

    setupCanvasEvents(
        () => ({ w: appState.currentImgW, h: appState.currentImgH }),
        () => ({
            original: getShownSourceImageData(),
            decoded: appState.decodedImageData,
            getCommandText: (px) => {
                const cmd = appState.latestCommandArray && appState.latestCommandArray[px];
                if (!cmd) return null;
                const step = appState.encodeStep || getBuilderStep();
                const offset = parseInt(document.getElementById('pal-offset-input')?.value) || 0;
                return describeCommand(cmd, step, offset);
            }
        }),
        // Linksklick im Original-/Fehlerbild oder im Dekodierten: Pixel im
        // Fehlerbild-Fenster auswählen (Fenster öffnet sich bei Bedarf).
        (x, y) => {
            if (!errorWindow) return;
            try {
                errorWindow.selectByCoord(x, y);
            } catch (err) {
                console.error('Pixel-Auswahl fehlgeschlagen:', err);
                updateProgress(`FEHLER bei der Auswahl: ${(err && err.message) || err}`, 100, 100);
                return;
            }
            updateProgress(`Pixel ausgewählt: X ${x}, Y ${y} — Werte-Liste im Fehler-Fenster`, 100, 100);
            // Kurze, unübersehbare Bestätigung an beiden Panes
            ['pane-left', 'pane-right'].forEach(id => {
                const el = document.getElementById(id);
                if (!el) return;
                el.style.outline = '3px solid #ffd400';
                setTimeout(() => { el.style.outline = ''; }, 250);
            });
        }
    );

    // Maus-Hinweis an beiden Panes
    ['pane-left', 'pane-right'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.title = 'Linksklick: Pixel im Fehler-Fenster auswählen · rechte Maustaste ziehen: verschieben';
    });

    ['fit', '1x', '2x', '4x', '8x', '16x', '32x', '64x'].forEach(mode => {
        let btn = document.getElementById(`btn-zoom-${mode}`);
        if (btn) btn.addEventListener('click', () => setZoomMode(mode, appState.currentImgW, appState.currentImgH));
    });
    
    setTimeout(() => setZoomMode('fit', appState.currentImgW, appState.currentImgH), 100);

    // 3. ROI (REGION OF INTEREST)
    optRegion = { x: 0, y: 0, width: appState.currentImgW, height: appState.currentImgH };
    const btnDrawRegion = document.getElementById('btn-draw-region');
    const btnResetRegion = document.getElementById('btn-reset-region');
    
    btnDrawRegion.addEventListener('click', () => { isRegionModeActive = true; setPickEnabled(false); canvasOrig.style.cursor = 'crosshair'; });
    btnResetRegion.addEventListener('click', () => {
        isRegionModeActive = false; setPickEnabled(true); canvasOrig.style.cursor = 'grab';
        optRegion = { x: 0, y: 0, width: appState.currentImgW, height: appState.currentImgH };
        document.getElementById('region-info').innerText = 'Bereich: Ganzes Bild';
        ctxOrig.putImageData(getShownSourceImageData(), 0, 0);
    });

    canvasOrig.addEventListener('mousedown', (e) => {
        if (!isRegionModeActive) return;
        e.stopPropagation(); isDrawingRegion = true;
        let rect = canvasOrig.getBoundingClientRect();
        startX = Math.floor((e.clientX - rect.left) * (canvasOrig.width / rect.width));
        startY = Math.floor((e.clientY - rect.top) * (canvasOrig.height / rect.height));
    });
    canvasOrig.addEventListener('mousemove', (e) => {
        if (!isDrawingRegion) return; e.stopPropagation();
        let rect = canvasOrig.getBoundingClientRect();
        let curX = Math.floor((e.clientX - rect.left) * (canvasOrig.width / rect.width));
        let curY = Math.floor((e.clientY - rect.top) * (canvasOrig.height / rect.height));
        ctxOrig.putImageData(getShownSourceImageData(), 0, 0);
        ctxOrig.strokeStyle = "rgba(255,0,0,0.8)"; ctxOrig.lineWidth = 2; ctxOrig.setLineDash([5,5]);
        ctxOrig.strokeRect(startX, startY, curX - startX, curY - startY);
    });
    canvasOrig.addEventListener('mouseup', (e) => {
        if (!isDrawingRegion) return; e.stopPropagation();
        isDrawingRegion = false; isRegionModeActive = false; setPickEnabled(true); canvasOrig.style.cursor = 'grab';
        let rect = canvasOrig.getBoundingClientRect();
        let endX = Math.floor((e.clientX - rect.left) * (canvasOrig.width / rect.width));
        let endY = Math.floor((e.clientY - rect.top) * (canvasOrig.height / rect.height));
        optRegion.x = Math.max(0, Math.min(startX, endX)); optRegion.y = Math.max(0, Math.min(startY, endY));
        optRegion.width = Math.min(appState.currentImgW - optRegion.x, Math.abs(endX - startX));
        optRegion.height = Math.min(appState.currentImgH - optRegion.y, Math.abs(endY - startY));
        if (optRegion.width === 0) optRegion.width = 1;
        if (optRegion.height === 0) optRegion.height = 1;
        document.getElementById('region-info').innerText = `Bereich: X:${optRegion.x} Y:${optRegion.y} B:${optRegion.width} H:${optRegion.height}`;
        ctxOrig.putImageData(getShownSourceImageData(), 0, 0);
        ctxOrig.strokeRect(optRegion.x, optRegion.y, optRegion.width, optRegion.height);
    });

    // 4. FORMAT-WECHSEL & UI-LOGIK

    // Alles erklärende steht in den Tooltips (Hover), nicht in der Fläche.
    // Hier werden sie für das aktuelle Format und die aktuellen Werte gesetzt:
    //  · Schwelle  → Einheit, 8000-Peak-Grenze, Phasen-Tabelle des Formats
    //  · Anker     → was die Toleranz bedeutet, mit Messwert
    //  · Modifizieren → was mit den jetzigen Einstellungen passieren wird
    function updateSmartTooltips() {
        const info = getRasterInfo(appState.currentFormat);

        let phaseTxt;
        if (!info) {
            phaseTxt = `Dieses Format hat kein Mischraster — es gibt nur eine Positionsart. `
                + `Verschieben auf eine stärkere Position ist nicht möglich, es wirkt nur die Wavelet-Dämpfung.`;
        } else {
            const rows = [];
            for (let i = 0; i < info.period; i++) {
                rows.push(`Pos ${i}: ${info.names[i]} mit ${info.slots[i]} Plätzen (${info.weak.has(i) ? 'schwach' : 'ZIEL'})`);
            }
            phaseTxt = info.weak.size === 0
                ? `Raster (Periode ${info.period}): ${rows.join(', ')}. Keine Position ist schwach — `
                  + `es gibt nichts, wohin eine Kante ausweichen könnte; es wirkt nur die Dämpfung.`
                : `Raster (Periode ${info.period}): ${rows.join(', ')}. Schwach = weniger als die Hälfte der Plätze `
                  + `der stärksten Position (${info.maxSlots}); dorthin wird nicht verschoben, sondern auf eine ZIEL-Position. `
                  + `Gemessen an einem echten Foto tragen die schwachen Positionen 62,8 % des Fehlers bei 50 % der Pixel, `
                  + `und 11,9 % der Pixel (harte Kanten) tragen 71,1 % des Fehlers.`;
        }

        const thrEl = document.getElementById('st-threshold');
        const thrLabel = document.getElementById('st-threshold-label');
        const thrTxt = `Nur Artefakte ab dieser Schwelle werden bearbeitet; 0 = es wird nichts verändert. `
            + `Einheit ist die HL-Magnitude — der luma-gewichtete HOCHPASS des Fehlers, nicht der Fehler selbst. `
            + `Ein flächiger Farbfehler hat daher kaum HL, ein Kantenwechsel viel. Es werden höchstens 8000 Peaks `
            + `bearbeitet (die stärksten), deshalb wirken Werte wie 1…8 praktisch gleich. `
            + `STÄRKSTE EINSTELLUNG: 1. Gemessen am Testbild (876x882, feste Palette) mit Anker 255: die Werte 1…24 `
            + `wählen dieselben 8000 Peaks und dieselben 1334 Verschiebungen; ein kleinerer Wert dämpft aber mehr `
            + `Pixel (Schwelle 1 → 42 638 px, Schwelle 24 → 22 564 px). Ab etwa 30 sinkt die Peak-Zahl und damit auch `
            + `das Verschieben (Schwelle 30 → 4304 Peaks, 713 Verschiebungen). ${phaseTxt}`;
        if (thrLabel) thrLabel.title = thrTxt;
        if (thrEl) thrEl.title = thrTxt;

        const tolEl = document.getElementById('st-anchor-tol');
        const tolLabel = document.getElementById('st-anchor-tol-label');
        const tolTxt = `Ankerfarben-Toleranz: RGB-Abstand (0–255) zur nächsten erreichbaren Palettenfarbe. `
            + `Geprüft wird gegen die STÄRKSTE Position. Hat selbst die keine Palettenfarbe in diesem Abstand, `
            + `kann Verschieben nichts retten — der Peak wird nur gedämpft. Größer = mehr Peaks dürfen verschoben werden; `
            + `0 = alles gilt als ohne Ankerfarbe, es wird gar nicht verschoben. `
            + `STÄRKSTE EINSTELLUNG: 255 (dann gilt kein Peak als ankerlos und es wird maximal verschoben). `
            + `Gemessen am Testbild (876x882, Schwelle 8): Anker 0 → 0 Verschiebungen, Standard 24 → 1052, `
            + `Anker 255 → 1334. Standard 24.`;
        if (tolLabel) tolLabel.title = tolTxt;
        if (tolEl) tolEl.title = tolTxt;

        // Was passiert mit den JETZIGEN Einstellungen?
        const btn = document.getElementById('btn-modify-image');
        if (btn) {
            const thr = parseInt(thrEl?.value) || 0;
            const tol = parseInt(tolEl?.value) || 0;
            const sb = parseInt(document.getElementById('snap-black')?.value) || 0;
            const sw = parseInt(document.getElementById('snap-white')?.value) || 0;
            const parts = [];
            if (thr <= 0) {
                parts.push('Schwelle 0 → es wird nichts verschoben und nichts gedämpft');
            } else if (!info) {
                parts.push(`Schwelle ${thr} → es wird nur gedämpft (kein Mischraster)`);
            } else if (tol <= 0) {
                parts.push(`Schwelle ${thr} → Toleranz 0, es wird nicht verschoben, nur gedämpft`);
            } else {
                parts.push(`Schwelle ${thr} → Kanten werden auf die ZIEL-Positionen verschoben (Toleranz ${tol}), der Rest gedämpft`);
            }
            if (sb > 0) parts.push(`Schwarz-Snap aktiv (r+g+b < ${sb} → exakt 0)`);
            if (sw > 0) parts.push(`Weiß-Snap aktiv (fast weiß < ${sw} → exakt 255)`);
            if (thr <= 0 && sb <= 0 && sw <= 0) parts.push('Ergebnis: das Bild bleibt unverändert');
            btn.title = `Modifiziert das ORIGINAL und legt das Ergebnis als modifiziertes Bild ab; `
                + `danach »2. Codieren« drücken. Jetzt: ${parts.join(' · ')}. `
                + `Die Dämpfung zieht geglättete Werte auf eine Palettenfarbe, die die Position auch anspringen kann `
                + `(»Palettentreue«) — ohne das erzeugt sie Mischfarben, die der Codec nicht treffen kann. `
                + `STÄRKSTE EINSTELLUNG: Schwelle 1 + Anker 255 (dämpft und verschiebt am meisten); `
                + `0 bei der Schwelle schaltet die Modifikation ganz ab. Stärke ≠ besser — wie gut das Ergebnis `
                + `wird, siehst du erst nach dem Codieren im Fehlerbild.`;
        }
    }

    function handleFormatChange() {
        let fmtSelect = document.getElementById('format');
        appState.currentFormat = fmtSelect ? fmtSelect.value : "HAM_32BIT_63436343";
        let config = HAM_CONFIGS[appState.currentFormat];
        let isPalFormat = config && config.isPaletted;
        
        refreshStatusText(appState);

        let paletteBox = document.getElementById('palette-box');
        // Palette nur zeigen, wenn das Format sie überhaupt benutzt: reine
        // Delta-Formate und Mischformate ohne Ankerslots arbeiten ausschließlich
        // mit Farbschritten (leere und bunte Palette ergeben identische Nutzlast).
        const nutztPalette = isPalFormat && formatHasAnchors(appState.currentFormat);
        if (paletteBox) paletteBox.style.display = nutztPalette ? 'flex' : 'none';
        
        let btnBuilder = document.getElementById('btn-builder');
        if (btnBuilder) btnBuilder.disabled = !isPalFormat || !appState.originalImageData;
        
        let smartGroup = document.getElementById('smart-target-group');
        if (smartGroup) smartGroup.style.display = isPalFormat ? 'flex' : 'none';
        let btnModify = document.getElementById('btn-modify-image');
        if (btnModify) btnModify.disabled = !isPalFormat || !appState.originalImageData;

        updateSmartTooltips();

        // Zeilenanker nur anbieten, wenn das Format an Zeilenanfängen Anker hat.
        // Sonst würde ein Anker erzwungen, den das Format nicht kodieren kann.
        const rowAnchorBox = document.getElementById('row-anchors');
        if (rowAnchorBox) {
            const breite = appState.currentImgW || 0;
            const moeglich = isPalFormat && breite > 0 && formatSupportsRowAnchors(appState.currentFormat, breite);
            rowAnchorBox.disabled = !moeglich;
            if (!moeglich && rowAnchorBox.checked) rowAnchorBox.checked = false;
            rowAnchorBox.title = moeglich
                ? `Anker am Anfang jeder Zeile erzwingen (für Zeilensprung/Interlace ohne Puffer). Gemessen bei 640×512: HAM03 +22,7 %, HAM04 +0,6 %, HAM05 +0,4 %, HAM06 +0,08 %, HAM08 +0,04 % MSE.`
                : `Für ${appState.currentFormat} bei ${breite || '?'} px nicht möglich: das Format hat an Zeilenanfängen keinen Anker (reine Delta-Formate und die 256-Bit-Formate bei 640 px Breite).`;
        }

        renderPaletteWithLocks(appState);
    }
    
    document.getElementById('format').value = appState.currentFormat;
    document.getElementById('format').addEventListener('change', handleFormatChange);
    document.getElementById('pal-offset-input').addEventListener('change', handleFormatChange);

    // Tooltips bei Parameteränderung mitziehen (damit die Vorschau im
    // Modifizieren-Tooltip stimmt)
    for (const id of ['st-threshold', 'st-anchor-tol', 'snap-black', 'snap-white']) {
        const el = document.getElementById(id);
        if (el) { el.addEventListener('input', updateSmartTooltips); el.addEventListener('change', updateSmartTooltips); }
    }
    updateSmartTooltips();

    // RESET PALETTE BUTTON LOGIK
    document.getElementById('btn-reset-palette')?.addEventListener('click', async () => {
        if (!confirm("Möchtest du alle ungesperrten Farben dieser Bank auf Schwarz (0,0,0) zurücksetzen?")) return;
        let config = HAM_CONFIGS[appState.currentFormat] || HAM_CONFIGS["HAM_32BIT_63436343"];
        let slotsPerBank = slotsPerBankOf(appState.currentFormat);
        let currentOffset = parseInt(document.getElementById('pal-offset-input')?.value || 0);

        for (let i = 0; i < slotsPerBank; i++) {
            let absSlot = (currentOffset + i) % 256;
            if (absSlot === 0 || lockedSlots.has(absSlot)) continue; // Slot 0 und gesperrte Slots überspringen
            appState.globalPaletteRAM[absSlot * 3]     = 0;
            appState.globalPaletteRAM[absSlot * 3 + 1] = 0;
            appState.globalPaletteRAM[absSlot * 3 + 2] = 0;
        }

        renderPaletteWithLocks(appState);
        await triggerEncode();
    });
    
    handleFormatChange();

    // Hook für Live-Video-Frames aus src/main.js
    appState.onVideoFrame = async (imageData) => {
        appState.originalImageData = imageData;
        renderSourcePane();
        await triggerEncode();
    };
    appState.onDecodedFrame = (imageData) => {
        appState.decodedImageData = imageData;
        ctxDec.putImageData(imageData, 0, 0);
    };

    // 5. HAUPT-ENCODER LOGIK
    const btnEncode = document.getElementById('btn-encode');
    const btnSave = document.getElementById('btn-save');

    // Der Schritt wird an genau einer Stelle gelesen: die drei Eingabefelder
    // „Schritt" im Codierbereich. Vorher stand hier überall hart {4,4,4}, die
    // Felder hatten keine Wirkung — und beim Speichern landete trotzdem 4 im
    // Dateikopf, auch wenn mit etwas anderem gerechnet worden wäre.
    function getBuilderStep() {
        const lies = (id) => {
            const el = document.getElementById(id);
            const v = el ? parseInt(el.value, 10) : NaN;
            return Number.isFinite(v) && v >= 1 ? Math.min(128, v) : 4;
        };
        return { r: lies('ham-step-r'), g: lies('ham-step-g'), b: lies('ham-step-b') };
    }

    async function triggerEncode() {
        let format = appState.currentFormat;
        let step = getBuilderStep();
        let strategy = document.getElementById('encode-strategy').value;
        let metric = document.getElementById('encode-metric').value;
        let offset = parseInt(document.getElementById('pal-offset-input')?.value || 0);

        let is16BitClass = (format === "HAM12" || format === "HAM16");
        // Der tatsächlich verwendete Schritt wird gemerkt: Speichern, Fehlerfenster
        // und lokales Nachcodieren müssen mit genau diesen Werten arbeiten.
        appState.encodeStep = { r: step.r, g: step.g, b: step.b };
        appState.globalPaletteRAM[0] = 0; appState.globalPaletteRAM[1] = 0; appState.globalPaletteRAM[2] = 0;

        // Vorabprüfung: Zeilenanker sind nicht bei jedem Format möglich. Ohne
        // diese Prüfung würde an Zeilenanfängen ein Anker erzwungen, den das
        // Format nicht kodieren kann — die gespeicherte Datei dekodiert dann
        // voellig anders als die Vorschau (stiller Datenverlust).
        const willRowAnchors = !!document.getElementById('row-anchors')?.checked;
        if (willRowAnchors && !is16BitClass && !formatSupportsRowAnchors(format, appState.currentImgW)) {
            const ra = document.getElementById('row-anchors');
            if (ra) ra.checked = false;
            updateProgress(`Zeilenanker für ${format} bei ${appState.currentImgW} px nicht möglich — das Format hat an Zeilenanfängen keinen Anker. Option wurde abgeschaltet, es wird ohne Ankerzwang kodiert.`, 100, 100);
        } else if (willRowAnchors && is16BitClass) {
            const ra = document.getElementById('row-anchors');
            if (ra) ra.checked = false;
            updateProgress(`Zeilenanker gelten nur für Paletten-Formate, nicht für ${format}. Option wurde abgeschaltet.`, 100, 100);
        }

        // Codiert wird die aktuell angezeigte Quelle (Original oder Smart Target).
        let sourceData = getEncodeSourceImageData().data;
        // Quelle merken: Der lokale Re-Encode im Fehlerbild-Fenster ist nur gültig,
        // wenn die Befehle zu diesem Bild gehören.
        appState.commandSource = getEncodeSourceImageData();
        let decodedPixels = null;

        updateProgress("Starte Codierung...", 0, 100);

        if (format === "DXT1") {
            appState.latestPackedData = encodeDXT1(sourceData, appState.currentImgW, appState.currentImgH);
            decodedPixels = decodeDXT1(appState.latestPackedData, appState.currentImgW, appState.currentImgH);
            appState.latestCommandArray = [];
        } else if (is16BitClass) {
            appState.latestCommandArray = await encodeHam12_16(sourceData, appState.currentImgW, appState.currentImgH, format, step, strategy, metric, 1, updateProgress, 0, 0);
            appState.latestPackedData = packHam12_16(appState.latestCommandArray, format);
            decodedPixels = decodeHam12_16(appState.latestCommandArray, appState.currentImgW, appState.currentImgH, step);
        } else {
            // Zeilenanker: Option fuer Zeilensprung/Interlace ohne Puffer
            const forceRowAnchors = !!document.getElementById('row-anchors')?.checked;
            let encodeRes = await encodePaletted(sourceData, appState.currentImgW, appState.currentImgH, format, step, appState.globalPaletteRAM, offset, strategy, metric, updateProgress, 0, 0, 15.0, 6, forceRowAnchors);
            if (encodeRes.warnings && encodeRes.warnings.length) {
                // Der Encoder hat eine Einstellung nicht wie gewuenscht umsetzen
                // koennen — das muss sichtbar sein, nicht nur im Log.
                encodeWarnings = encodeRes.warnings.slice();
            }
            appState.latestCommandArray = encodeRes.commands;
            appState.latestPackedData = packPaletted(appState.latestCommandArray, format);
            decodedPixels = decodePaletted(appState.latestCommandArray, appState.currentImgW, appState.currentImgH, step, appState.globalPaletteRAM, offset);
        }

        appState.decodedImageData = new ImageData(decodedPixels, appState.currentImgW, appState.currentImgH);
        ctxDec.putImageData(appState.decodedImageData, 0, 0);

        // Fehlerbild beim Codieren erzeugen: |Original - Decodiert| je Kanal.
        let errInfoMsg = "";
        try {
            const errThreshold = parseInt(document.getElementById('st-threshold')?.value) || 0;
            const errInfo = buildErrorMap(sourceData, decodedPixels, appState.currentImgW, appState.currentImgH, errThreshold);
            appState.errorViewData = new ImageData(errInfo.errorMap, appState.currentImgW, appState.currentImgH);
            if (getViewMode() === 'error') renderSourcePane(); else updateToggleUI();
            errInfoMsg = ` — Fehlerbild |Δ|max ${errInfo.max} (Mittel ${errInfo.mean.toFixed(1)})`
                + (errThreshold > 0 ? `; Schwelle ${errThreshold} → ${errInfo.overCount} px betroffen` : '')
                + ` (Schwellen-Vorschlag: ${errInfo.thresholdSuggestion})`;
        } catch (e) {
            console.warn('Fehlerbild konnte nicht erzeugt werden:', e);
        }

        const warnMsg = (encodeWarnings && encodeWarnings.length) ? ` ⚠ ${encodeWarnings.join(' · ')}` : '';
        updateProgress(`Fertig${errInfoMsg}${warnMsg}`, 100, 100);
        btnSave.disabled = false;
        if(document.getElementById('btn-debug-roundtrip')) document.getElementById('btn-debug-roundtrip').disabled = false;
        
        // UI aktualisieren, falls sich RAM geändert hat
        renderPaletteWithLocks(appState);
        refreshStatusText(appState);
        if (errorWindow && errorWindow.isOpen()) errorWindow.refresh();
    }

    btnEncode.addEventListener('click', async () => {
        btnEncode.disabled = true; btnSave.disabled = true;
        await triggerEncode();
        btnEncode.disabled = false;
    });

    // 5b. SMART TARGET (Wavelet-Feedback-Loop) LOGIK
    const btnModify = document.getElementById('btn-modify-image');
    const swOrig = document.getElementById('sw-original');
    const swMod = document.getElementById('sw-modified');
    const swErr = document.getElementById('sw-error');
    const btnReplace = document.getElementById('btn-replace-original');
    const btnSnapTransfer = document.getElementById('btn-snap-transfer');

    function originalIsDummy() {
        if (!appState.originalImageData) return true;
        const d = appState.originalImageData.data;
        for (let i = 0; i < d.length; i++) { if (d[i] !== 0) return false; }
        return true;
    }

    btnModify.addEventListener('click', async () => {
        if (originalIsDummy()) {
            alert("Für die Bild-Modifikation musst du zuerst ein echtes Originalbild (.png/.jpg) laden!");
            return;
        }
        let format = appState.currentFormat;
        let config = HAM_CONFIGS[format];
        if (!config || !config.isPaletted) return;
        let step = appState.encodeStep || getBuilderStep();
        let metric = document.getElementById('encode-metric').value;
        let strategy = document.getElementById('encode-strategy').value;
        let offset = parseInt(document.getElementById('pal-offset-input')?.value || 0);
        let snapBlack = parseInt(document.getElementById('snap-black')?.value) || 0;
        let snapWhite = parseInt(document.getElementById('snap-white')?.value) || 0;
        const anchorTolEl = document.getElementById('st-anchor-tol');
        const anchorTol = anchorTolEl ? (parseInt(anchorTolEl.value) || 0) : 24;
        const peakThreshold = parseInt(document.getElementById('st-threshold')?.value) || 0;

        // Bei Schwelle 0 und ohne Snap passiert nichts — dann gar nicht erst rechnen.
        if (peakThreshold <= 0 && snapBlack <= 0 && snapWhite <= 0) {
            updateProgress('Nichts zu tun: Änderungs-Schwelle ist 0 und beide Snaps sind aus.', 0, 100);
            return;
        }

        btnModify.disabled = true; btnEncode.disabled = true; btnSave.disabled = true;
        try {
            // Smart Target rechnet immer vom ORIGINAL (nicht vom Fehlerbild/Modifizierten)
            const srcForTarget = appState.originalImageData ? appState.originalImageData.data : getEncodeSourceImageData().data;
            const { target, log } = await generateSmartTarget({
                sourceData: srcForTarget,
                width: appState.currentImgW,
                height: appState.currentImgH,
                step, metric, format,
                paletteRAM: appState.globalPaletteRAM,
                offset, strategy,
                snapBlack, snapWhite, peakThreshold, anchorTol,
                onProgress: updateProgress
            });
            appState.modifiedImageData = new ImageData(new Uint8ClampedArray(target), appState.currentImgW, appState.currentImgH);
            appState.errorViewData = null; // Fehlerbild entsteht erst beim nächsten Codieren
            appState.viewMode = 'modified';
            appState.showModified = true;
            renderSourcePane();
            const summary = log.length > 0 ? log[log.length - 1] : 'fertig';
            // Kein automatisches Codieren: der Nutzer drückt selbst "2. Codieren".
            updateProgress(`Smart Target fertig — ${summary}. Zum Übernehmen "2. Codieren" drücken.`, 100, 100);
        } finally {
            btnModify.disabled = false;
            btnEncode.disabled = false;
        }
    });

    swOrig.addEventListener('click', () => {
        appState.viewMode = 'original';
        appState.showModified = false;
        renderSourcePane();
    });

    swMod.addEventListener('click', () => {
        if (!appState.modifiedImageData) return;
        appState.viewMode = 'modified';
        appState.showModified = true;
        renderSourcePane();
    });

    swErr.addEventListener('click', () => {
        if (!appState.errorViewData) return;
        appState.viewMode = 'error';
        renderSourcePane();
    });

    // Snap vom Original ins modifizierte Bild: Quelle ist IMMER das Original.
    // Das modifizierte Bild wird jedes Mal frisch als "Original + Snap" erzeugt
    // (kein Aufsummieren auf ein evtl. schon modifiziertes Bild).
    // Kein automatisches Codieren — der Nutzer drückt selbst "2. Codieren".
    btnSnapTransfer.addEventListener('click', () => {
        if (!appState.originalImageData) return;
        const blackThreshold = parseInt(document.getElementById('snap-black')?.value) || 0;
        const whiteThreshold = parseInt(document.getElementById('snap-white')?.value) || 0;
        if (blackThreshold <= 0 && whiteThreshold <= 0) {
            return alert("Bitte zuerst Schwarz-Snap und/oder Weiß-Snap auf einen Wert > 0 setzen.");
        }

        const w = appState.originalImageData.width || appState.currentImgW;
        const h = appState.originalImageData.height || appState.currentImgH;

        // Immer vom Original starten (Original + Snap)
        appState.modifiedImageData = new ImageData(
            new Uint8ClampedArray(appState.originalImageData.data), w, h
        );
        const { blacks, whites } = applySnapFromOriginal(
            appState.originalImageData.data,
            appState.modifiedImageData.data,
            blackThreshold, whiteThreshold
        );

        appState.errorViewData = null; // Fehlerbild entsteht erst beim nächsten Codieren
        appState.viewMode = 'modified';
        appState.showModified = true;
        renderSourcePane();
        updateProgress(`Snap aus Original übernommen: ${blacks} px → Schwarz, ${whites} px → Weiß. Zum Übernehmen "2. Codieren" drücken.`, 100, 100);
    });

    btnReplace.addEventListener('click', () => {
        if (!appState.modifiedImageData) return;
        if (!confirm("Modifiziertes Bild als neues Original übernehmen? (Das bisherige Original wird ersetzt)")) return;
        appState.originalImageData = appState.modifiedImageData;
        appState.modifiedImageData = null;
        appState.errorViewData = null;
        appState.viewMode = 'original';
        appState.showModified = false;
        renderSourcePane();
        updateProgress("Modifiziertes Bild als neues Original übernommen", 100, 100);
    });

    btnSave.addEventListener('click', () => {
        if (!appState.latestPackedData) return;
        let fmt = appState.currentFormat;
        let customName = prompt("Bitte Dateinamen eingeben (ohne Endung):", `${appState.currentImgFileName}_${fmt.toLowerCase()}`);
        if (!customName) return;

        let step = appState.encodeStep || getBuilderStep();
        let offset = parseInt(document.getElementById('pal-offset-input')?.value || 0);

        // Kopf und Palette kommen aus dem gemeinsamen Datei-Modul — dieselbe
        // Quelle, die beim Laden wieder parst. Vorher war der Kopf hier von Hand
        // gebaut; Speichern und Laden konnten so auseinanderlaufen.
        const buffer = buildHamFile({
            width: appState.currentImgW,
            height: appState.currentImgH,
            format: fmt,
            step,
            offset,
            palette: appState.globalPaletteRAM,
            payload: appState.latestPackedData
        });

        const url = URL.createObjectURL(new Blob([buffer]));
        const a = document.createElement('a');
        a.href = url; a.download = `${customName}.ham`;
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        URL.revokeObjectURL(url);
    });

    const btnDebug = document.getElementById('btn-debug-roundtrip');
    btnDebug.addEventListener('click', async () => {
        if (appState.originalImageData.data.every(val => val === 0)) {
            alert("Für den Debug-Vergleich musst du zuerst ein echtes Originalbild (.png/.jpg) laden!");
            return;
        }
        let fmt = appState.currentFormat;
        let step = appState.encodeStep || getBuilderStep();
        let strat = document.getElementById('encode-strategy').value;
        let met = document.getElementById('encode-metric').value;
        let off = parseInt(document.getElementById('pal-offset-input')?.value || 0);

        if (fmt === "HAM12" || fmt === "HAM16") await debugRoundtripHam12_16(appState.originalImageData.data, appState.currentImgW, appState.currentImgH, fmt, step, strat, met);
        else await debugRoundtripPaletted(appState.originalImageData.data, appState.currentImgW, appState.currentImgH, fmt, step, appState.globalPaletteRAM, off, strat, met);
    });

    // --- FEHLER-ANALYSE LOGIK ---
    const btnAnalysis = document.getElementById('btn-analysis');
    const analysisModal = document.getElementById('analysis-modal');
    if (btnAnalysis && analysisModal) {
        btnAnalysis.addEventListener('click', () => {
            if (!appState.decodedImageData || !appState.originalImageData) return alert("Bitte zuerst codieren.");
            if (appState.originalImageData.data.every(v => v === 0)) return alert("Die Fehleranalyse benötigt das echte Originalbild!");

            analysisModal.style.display = 'block'; 
            let step = appState.encodeStep || getBuilderStep();
            let metric = document.getElementById('encode-metric').value;
            let config = HAM_CONFIGS[appState.currentFormat];
            let totalPixels = appState.currentImgW * appState.currentImgH;
            
            let stats = computeDetailedAnalysis(appState.originalImageData.data, appState.decodedImageData.data, appState.currentImgW, appState.currentImgH, 0, totalPixels, step, metric, config, optRegion);
            
            // MSE-Zusammenfassung (wie im Palette-Builder)
            let mseSummaryEl = document.getElementById('analysis-mse-summary');
            if (mseSummaryEl) {
                let avgMetricMse = stats.global.avgYuv.toFixed(2);
                let avgRgbMse = stats.global.avgRgb.toFixed(2);
                let pureMaxMse = 0, weightedMaxMse = 0, clusterCount = 0;
                const considerList = (list) => {
                    for (const e of list) {
                        clusterCount++;
                        if (e.mse > pureMaxMse) pureMaxMse = e.mse;
                        const w = e.mse * e.count;
                        if (w > weightedMaxMse) weightedMaxMse = w;
                    }
                };
                considerList(stats.global.top10);
                for (const b in stats.global.byBitDepth) considerList(stats.global.byBitDepth[b]);

                mseSummaryEl.innerHTML = `
                    <div style="color:#ffc107; font-weight:bold;">⌀ Metrik-MSE: ${avgMetricMse} <span style="color:#aaa; font-weight:normal;">(RGB: ${avgRgbMse})</span></div>
                    <div style="color:#4dabf7;">Max MSE: ${Math.round(pureMaxMse).toLocaleString('de-DE')} | Max gewichtet (MSE × Menge): ${Math.round(weightedMaxMse).toLocaleString('de-DE')}</div>
                    <div style="color:#aaa; font-size:11px;">Ausgewertet: ${totalPixels.toLocaleString('de-DE')} Pixel · ${clusterCount} Fehler-Cluster · Metrik: ${metric}</div>`;
            }
            
            let top5Div = document.getElementById('analysis-top5');
            if (top5Div) {
                top5Div.innerHTML = generateTop10Html(stats.global.top10);
                top5Div.onclick = (ev) => {
                    let item = ev.target.closest('.top10-cluster-item');
                    if (!item) return;
                    centerOnCoordinate(parseInt(item.dataset.x), parseInt(item.dataset.y), appState.currentImgW, appState.currentImgH);
                };
            }

            let histBody = document.getElementById('analysis-histogram-body');
            if (histBody) {
                let rows = [];
                let rgbBins = stats.histogram.rgbBins;
                let yuvBins = stats.histogram.yuvBins;
                
                for (let b = 0; b <= errorBins.length; b++) {
                    let rangeLabel = b === 0 ? `<= ${errorBins[0]}` : b === errorBins.length ? `> ${errorBins[errorBins.length-1]}` : `${errorBins[b-1]} - ${errorBins[b]}`;
                    let rgbCount = rgbBins[b] || 0;
                    let yuvCount = yuvBins[b] || 0;
                    let rgbPct = ((rgbCount / totalPixels) * 100).toFixed(2);
                    let yuvPct = ((yuvCount / totalPixels) * 100).toFixed(2);
                    rows.push(`<tr><td>${rangeLabel}</td><td>${rgbCount}</td><td>${rgbPct}%</td><td>${yuvCount}</td><td>${yuvPct}%</td></tr>`);
                }
                histBody.innerHTML = rows.join('');
            }
        });
        document.getElementById('btn-analysis-close').addEventListener('click', () => analysisModal.style.display = 'none');
    }

    // 6. TOP-BAR PALETTE RENDER LOGIK (Mit Hover-Tooltip)
    function renderPaletteWithLocks(appState) {
        const paletteContainer = document.getElementById('palette-pickers-container');
        if (!paletteContainer) return;
        paletteContainer.innerHTML = "";

        let config = HAM_CONFIGS[appState.currentFormat] || HAM_CONFIGS["HAM_32BIT_63436343"];
        let slotsPerBank = slotsPerBankOf(appState.currentFormat);
        let currentOffset = parseInt(document.getElementById('pal-offset-input')?.value || 0);

        for (let i = 0; i < slotsPerBank; i++) {
            let absSlot = (currentOffset + i) % 256;
            let r = appState.globalPaletteRAM[absSlot * 3];
            let g = appState.globalPaletteRAM[absSlot * 3 + 1];
            let b = appState.globalPaletteRAM[absSlot * 3 + 2];
            let isLocked = lockedSlots.has(absSlot);

            let wrapper = document.createElement('div');
            wrapper.style.cssText = "position:relative; display:inline-block; width:18px; height:18px; margin-right:2px; margin-bottom:2px;";
            wrapper.title = `Bank-Slot ${i} (Abs: ${absSlot})\nRGB(${r}, ${g}, ${b})${isLocked ? ' [Gesperrt]' : ''}`;

            let input = document.createElement('input');
            input.type = 'color'; input.className = 'palette-picker';
            input.value = rgbToHex(r, g, b);
            input.style.width = "100%"; input.style.height = "100%";
            if (absSlot === 0) input.disabled = true;

            let lockIcon = document.createElement('div');
            lockIcon.style.cssText = "position:absolute; top:1px; right:1px; font-size:9px; background:rgba(0,0,0,0.6); color:#fff; padding:1px 2px; border-radius:2px; pointer-events:none;";
            lockIcon.innerText = isLocked ? "🔒" : "";

            wrapper.addEventListener('click', (e) => {
                if (e.target !== input) {
                    if (absSlot === 0) return;
                    if (isLocked) lockedSlots.delete(absSlot); else lockedSlots.add(absSlot);
                    renderPaletteWithLocks(appState);
                }
            });

            input.addEventListener('input', (e) => {
                if (isLocked) { alert("Slot ist gesperrt!"); input.value = rgbToHex(r, g, b); return; }
                let [nr, ng, nb] = hexToRgb(e.target.value);
                appState.globalPaletteRAM[absSlot * 3] = nr; appState.globalPaletteRAM[absSlot * 3 + 1] = ng; appState.globalPaletteRAM[absSlot * 3 + 2] = nb;
            });

            wrapper.appendChild(input);
            wrapper.appendChild(lockIcon);
            paletteContainer.appendChild(wrapper);
        }
    }

    // 7. EXTERNALISIERTES PALETTE BUILDER MODAL INITIALISIEREN
    initPaletteBuilderUI(appState, {
        getOptRegion: () => optRegion,
        getLockedSlots: () => lockedSlots,
        getStep: getBuilderStep,
        getMetric: () => document.getElementById('encode-metric').value,
        getCurrentOffset: () => parseInt(document.getElementById('pal-offset-input')?.value || 0),
        triggerEncode: triggerEncode,
        renderPaletteWithLocks: renderPaletteWithLocks,
        centerOnCoordinate: centerOnCoordinate,
        generateTop10Html: generateTop10Html,
        generateHistogramHtml: generateHistogramHtml
    });

    // 8. FEHLERBILD-FENSTER (eigenes, verschiebbares Fenster)
    errorWindow = initErrorWindow(appState, {
        getStep: getBuilderStep,
        getMetric: () => document.getElementById('encode-metric').value,
        getOffset: () => parseInt(document.getElementById('pal-offset-input')?.value || 0),
        getFormat: () => appState.currentFormat,
        setStatus: (msg) => updateProgress(msg, 100, 100),
        // Zoomstufe + Bildmitte des Fensters auf die Hauptansichten übertragen
        // (links Original/Smart Target/Fehlerbild, rechts Dekodiert)
        onViewSync: (scale, x, y) => setZoomScale(scale, appState.currentImgW, appState.currentImgH, x, y),
        onLocalUpdate: () => {
            // Decode-Canvas, Fehlerbild-Pane, gepackte Daten, Palette & Status
            if (appState.decodedImageData) ctxDec.putImageData(appState.decodedImageData, 0, 0);
            if (getViewMode() === 'error') renderSourcePane(); else updateToggleUI();
            try {
                if (appState.latestCommandArray && HAM_CONFIGS[appState.currentFormat]?.isPaletted && appState.currentFormat !== "DXT1") {
                    appState.latestPackedData = packPaletted(appState.latestCommandArray, appState.currentFormat);
                }
            } catch (e) { console.warn('Neu-Packen nach lokaler Änderung fehlgeschlagen:', e); }
            renderPaletteWithLocks(appState);
            refreshStatusText(appState);
        },
        requestFullEncode: async () => { await triggerEncode(); }
    });
    document.getElementById('btn-error-window')?.addEventListener('click', () => errorWindow.open());
    document.getElementById('btn-next-error')?.addEventListener('click', () => errorWindow.nextHighest());
}