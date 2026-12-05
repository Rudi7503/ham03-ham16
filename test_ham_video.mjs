import assert from 'assert';
import { encodePaletted, packPaletted } from './src/core/module_paletted.js';
import { buildHamVideoFile, isHamVideoBytes, parseHamVideoHeader, decodeHamVideoFrame } from './src/core/ham_video.js';

const W = 40;
const H = 16;
const format = 'HAM_256BIT_12_48x5_4_DELTA';
const step = { r: 4, g: 4, b: 4 };
const pal = new Uint8Array(768);

const frames = [];
for (let f = 0; f < 3; f++) {
    const rgba = new Uint8Array(W * H * 4);
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
            const p = (y * W + x) * 4;
            rgba[p] = (x * 6 + f * 40) & 255;
            rgba[p + 1] = (y * 14 + f * 30) & 255;
            rgba[p + 2] = (x * 3 + y * 5 + f * 20) & 255;
            rgba[p + 3] = 255;
        }
    }
    const { commands } = await encodePaletted(rgba, W, H, format, step, pal, 0);
    frames.push(packPaletted(commands, format));
}

const hamvBytes = buildHamVideoFile({ width: W, height: H, fps: 15, format, step, offset: 0, palette: pal, frames });
assert.strictEqual(isHamVideoBytes(hamvBytes), true, 'HAMV Magic muss erkannt werden');

const hdr = parseHamVideoHeader(hamvBytes);
assert.strictEqual(hdr.width, W);
assert.strictEqual(hdr.height, H);
assert.strictEqual(hdr.fps, 15);
assert.strictEqual(hdr.frameCount, 3);
assert.strictEqual(hdr.frameBytes, frames[0].length);
assert.strictEqual(hdr.format, format);

for (let i = 0; i < 3; i++) {
    const dec = decodeHamVideoFrame(hdr, i);
    assert.strictEqual(dec.pixels.length, W * H * 4, `Frame ${i} Pixelanzahl stimmt`);
}

console.log(`OK   .hamv Roundtrip (${hdr.frameCount} Frames, ${hdr.width}x${hdr.height}, ${hdr.fps} fps, ${hamvBytes.length} Bytes, ${hdr.format})`);
