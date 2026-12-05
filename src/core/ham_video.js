// HAM-Video Dateiformat (.hamv, Version 1)
//
// Feste Frame-Größe (frameBytes) ermöglicht direktes O(1)-Seeking und
// 32/256-Bit-Burst-Streaming auf Amiga/FPGA.
//
// Kopfaufbau (Little-Endian):
//   0..3   : Magic "HAMV" [72, 65, 77, 86]
//   4      : Version (1)
//   5      : Endianness (0 = Little-Endian)
//   6..7   : width (uint16)
//   8..9   : height (uint16)
//   10..11 : fps (uint16)
//   12..15 : frameCount (uint32)
//   16..19 : frameBytes (uint32, Bytes pro gepacktem Frame)
//   20     : nameLen (uint8)
//   21..   : format (UTF-8, nameLen Bytes)
//   +0..2  : step.r, step.g, step.b (3 × uint8)
//   +3     : offset (uint8)
//   +4..771: palette (768 Bytes, 256 × RGB)
//   danach : frameCount × frameBytes gepackte Frame-Nutzlasten

import { decodeHamPayload } from './ham_file.js';

export const HAMV_VERSION = 1;
export const HAMV_MAGIC = [72, 65, 77, 86]; // "HAMV"

export function isHamVideoBytes(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (u8.length < 4) return false;
    for (let i = 0; i < 4; i++) {
        if (u8[i] !== HAMV_MAGIC[i]) return false;
    }
    return true;
}

export function buildHamVideoFile({
    width,
    height,
    fps = 15,
    format,
    step = { r: 4, g: 4, b: 4 },
    offset = 0,
    palette = null,
    frames = [],
    version = HAMV_VERSION
}) {
    if (!Array.isArray(frames) || frames.length === 0) {
        throw new Error('Keine Frames zum Schreiben vorhanden.');
    }
    const frameBytes = frames[0].length;
    for (let i = 1; i < frames.length; i++) {
        if (frames[i].length !== frameBytes) {
            throw new Error(`Frame ${i} hat ${frames[i].length} Bytes, erwartet ${frameBytes}.`);
        }
    }

    const nameBytes = new TextEncoder().encode(format);
    const headerBytes = 21 + nameBytes.length + 4 + 768;
    const totalBytes = headerBytes + frames.length * frameBytes;
    const buf = new Uint8Array(totalBytes);
    const dv = new DataView(buf.buffer);

    buf.set(HAMV_MAGIC, 0);
    dv.setUint8(4, version);
    dv.setUint8(5, 0); // Little-Endian
    dv.setUint16(6, width, true);
    dv.setUint16(8, height, true);
    dv.setUint16(10, fps, true);
    dv.setUint32(12, frames.length, true);
    dv.setUint32(16, frameBytes, true);
    dv.setUint8(20, nameBytes.length);

    let p = 21;
    buf.set(nameBytes, p); p += nameBytes.length;
    dv.setUint8(p++, step.r);
    dv.setUint8(p++, step.g);
    dv.setUint8(p++, step.b);
    dv.setUint8(p++, offset);
    if (palette) buf.set(palette.subarray(0, 768), p);
    p += 768;

    for (let i = 0; i < frames.length; i++) {
        buf.set(frames[i], p);
        p += frameBytes;
    }
    return buf;
}

export function parseHamVideoHeader(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (u8.length < 25) throw new Error(`HAMV-Datei zu kurz (${u8.length} Byte)`);
    if (!isHamVideoBytes(u8)) throw new Error('kein HAMV-Magic');

    const version = u8[4];
    if (version !== HAMV_VERSION) {
        throw new Error(`HAMV-Version ${version}, erwartet ${HAMV_VERSION}.`);
    }
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const littleEndian = u8[5] === 0;
    const width = dv.getUint16(6, littleEndian);
    const height = dv.getUint16(8, littleEndian);
    const fps = dv.getUint16(10, littleEndian) || 15;
    const frameCount = dv.getUint32(12, littleEndian);
    const frameBytes = dv.getUint32(16, littleEndian);
    const nameLen = u8[20];
    let p = 21;
    if (p + nameLen + 4 + 768 > u8.length) {
        throw new Error('HAMV-Kopf unvollständig');
    }
    const format = new TextDecoder().decode(u8.slice(p, p + nameLen)); p += nameLen;
    const step = { r: u8[p++], g: u8[p++], b: u8[p++] };
    const offset = u8[p++];
    const palette = u8.slice(p, p + 768); p += 768;

    const expectedTotal = p + frameCount * frameBytes;
    if (u8.length < expectedTotal) {
        throw new Error(`HAMV-Nutzlast abgeschnitten (${u8.length} < ${expectedTotal} Bytes)`);
    }

    return {
        version,
        width,
        height,
        fps,
        frameCount,
        frameBytes,
        format,
        step,
        offset,
        palette,
        headerBytes: p,
        data: u8
    };
}

export function decodeHamVideoFrame(hamv, frameIndex) {
    if (frameIndex < 0 || frameIndex >= hamv.frameCount) {
        throw new Error(`Frame-Index ${frameIndex} außerhalb 0..${hamv.frameCount - 1}`);
    }
    const start = hamv.headerBytes + frameIndex * hamv.frameBytes;
    const payload = hamv.data.subarray(start, start + hamv.frameBytes);
    return decodeHamPayload({
        width: hamv.width,
        height: hamv.height,
        format: hamv.format,
        step: hamv.step,
        offset: hamv.offset,
        palette: hamv.palette,
        payload
    });
}
