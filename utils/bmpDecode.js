// backend/utils/bmpDecode.js
// Minimal BMP reader for ERP employee photos (PayEmp.EmpImg is stored as
// BMP; sharp can't read BMP). Handles uncompressed (BI_RGB / BI_BITFIELDS
// with the standard masks) 8-, 24- and 32-bit images, bottom-up or top-down.
// Returns { width, height, channels: 3, data } for sharp({ raw }).
export function decodeBmp(buf) {
    if (!buf || buf.length < 54 || buf[0] !== 0x42 || buf[1] !== 0x4d) throw new Error("Not a BMP");
    const dataOffset = buf.readUInt32LE(10);
    const headerSize = buf.readUInt32LE(14);
    const width = buf.readInt32LE(18);
    const rawHeight = buf.readInt32LE(22);
    const bpp = buf.readUInt16LE(28);
    const compression = buf.readUInt32LE(30);
    if (![0, 3].includes(compression)) throw new Error(`Unsupported BMP compression ${compression}`);
    if (![8, 24, 32].includes(bpp)) throw new Error(`Unsupported BMP depth ${bpp}`);
    const height = Math.abs(rawHeight);
    const topDown = rawHeight < 0;
    if (width <= 0 || height <= 0 || width > 10000 || height > 10000) throw new Error("Bad BMP size");

    let palette = null;
    if (bpp === 8) {
        const colors = buf.readUInt32LE(46) || 256;
        const start = 14 + headerSize;
        palette = [];
        for (let i = 0; i < colors; i++) {
            const o = start + i * 4;
            palette.push([buf[o + 2], buf[o + 1], buf[o]]);
        }
    }
    const rowSize = Math.floor((bpp * width + 31) / 32) * 4;
    if (dataOffset + rowSize * height > buf.length) throw new Error("Truncated BMP");
    const out = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) {
        const srcRow = dataOffset + (topDown ? y : height - 1 - y) * rowSize;
        let d = y * width * 3;
        for (let x = 0; x < width; x++) {
            if (bpp === 8) {
                const c = palette[buf[srcRow + x]] || [0, 0, 0];
                out[d++] = c[0]; out[d++] = c[1]; out[d++] = c[2];
            } else {
                const o = srcRow + x * (bpp / 8);
                out[d++] = buf[o + 2]; out[d++] = buf[o + 1]; out[d++] = buf[o];
            }
        }
    }
    return { width, height, channels: 3, data: out };
}
