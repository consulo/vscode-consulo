/**
 * Builds a colour bitmap font (TrueType container with CBDT/CBLC tables) from PNG pictures. Every glyph is a square
 * picture that fills the em box, in one or more pixel sizes ("strikes"). No outlines are involved, so whatever the
 * pictures show - strokes, several colours - is kept as it is.
 */

const UNITS_PER_EM = 1024;
const ASCENDER = 896;
const DESCENDER = -128;
const FIRST_CODE_POINT = 0xE000;

function u16(value) {
    const buffer = Buffer.alloc(2);
    buffer.writeUInt16BE(value & 0xFFFF, 0);
    return buffer;
}

function i16(value) {
    const buffer = Buffer.alloc(2);
    buffer.writeInt16BE(value, 0);
    return buffer;
}

function u32(value) {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32BE(value >>> 0, 0);
    return buffer;
}

function u8(value) {
    return Buffer.from([value & 0xFF]);
}

function i8(value) {
    const buffer = Buffer.alloc(1);
    buffer.writeInt8(value, 0);
    return buffer;
}

function tag(text) {
    return Buffer.from(text, 'ascii');
}

function pad4(buffer) {
    const rest = buffer.length % 4;
    return rest === 0 ? buffer : Buffer.concat([buffer, Buffer.alloc(4 - rest)]);
}

function checksum(buffer) {
    const padded = pad4(buffer);
    let sum = 0;
    for (let i = 0; i < padded.length; i += 4) {
        sum = (sum + padded.readUInt32BE(i)) >>> 0;
    }
    return sum;
}

function head() {
    return Buffer.concat([
        u32(0x00010000), u32(0x00010000), u32(0), u32(0x5F0F3CF5),
        u16(0x000B), u16(UNITS_PER_EM),
        Buffer.alloc(8), Buffer.alloc(8),
        i16(0), i16(DESCENDER), i16(UNITS_PER_EM), i16(ASCENDER),
        u16(0), u16(8), i16(2), i16(0), i16(0)
    ]);
}

function hhea(glyphCount) {
    return Buffer.concat([
        u32(0x00010000), i16(ASCENDER), i16(DESCENDER), i16(0),
        u16(UNITS_PER_EM), i16(0), i16(0), i16(UNITS_PER_EM),
        i16(1), i16(0), i16(0),
        i16(0), i16(0), i16(0), i16(0),
        i16(0), u16(glyphCount)
    ]);
}

function maxp(glyphCount) {
    return Buffer.concat([
        u32(0x00010000), u16(glyphCount),
        u16(0), u16(0), u16(0), u16(0),
        u16(2), u16(0), u16(0), u16(0), u16(0), u16(0), u16(0), u16(0), u16(0)
    ]);
}

function hmtx(glyphCount) {
    const parts = [];
    for (let i = 0; i < glyphCount; i++) {
        parts.push(u16(UNITS_PER_EM), i16(0));
    }
    return Buffer.concat(parts);
}

function os2(lastCodePoint) {
    return Buffer.concat([
        u16(3), i16(UNITS_PER_EM), u16(400), u16(5), u16(0),
        i16(0), i16(0), i16(0), i16(0), i16(0), i16(0), i16(0), i16(0), i16(0), i16(0),
        i16(0), Buffer.alloc(10),
        u32(0), u32(0), u32(0), u32(0),
        tag('CNSL'), u16(0x0040), u16(FIRST_CODE_POINT), u16(lastCodePoint),
        i16(ASCENDER), i16(DESCENDER), i16(0), u16(ASCENDER), u16(-DESCENDER),
        u32(0), u32(0),
        i16(0), i16(0), u16(0), u16(32), u16(0)
    ]);
}

function name(family) {
    const records = [
        [1, family], [2, 'Regular'], [3, family + ' 1.0'], [4, family], [5, 'Version 1.0'], [6, family.replace(/[^A-Za-z0-9]/g, '')]
    ];

    const strings = [];
    const entries = [];
    let offset = 0;
    for (const [id, text] of records) {
        const encoded = Buffer.alloc(text.length * 2);
        for (let i = 0; i < text.length; i++) {
            encoded.writeUInt16BE(text.charCodeAt(i), i * 2);
        }
        entries.push(Buffer.concat([u16(3), u16(1), u16(0x0409), u16(id), u16(encoded.length), u16(offset)]));
        strings.push(encoded);
        offset += encoded.length;
    }

    return Buffer.concat([u16(0), u16(records.length), u16(6 + records.length * 12), ...entries, ...strings]);
}

function post() {
    return Buffer.concat([u32(0x00030000), u32(0), i16(0), i16(0), u32(1), u32(0), u32(0), u32(0), u32(0)]);
}

function cmap(glyphCount) {
    const lastCodePoint = FIRST_CODE_POINT + glyphCount - 2;
    const segCount = 2;
    const subtable = Buffer.concat([
        u16(4), u16(16 + segCount * 8), u16(0),
        u16(segCount * 2), u16(4), u16(1), u16(0),
        u16(lastCodePoint), u16(0xFFFF),
        u16(0),
        u16(FIRST_CODE_POINT), u16(0xFFFF),
        u16((1 - FIRST_CODE_POINT) & 0xFFFF), u16(1),
        u16(0), u16(0)
    ]);
    return Buffer.concat([u16(0), u16(1), u16(3), u16(1), u32(12), subtable]);
}

function lineMetrics(ppem) {
    const ascender = Math.round(ppem * ASCENDER / UNITS_PER_EM);
    const descender = ascender - ppem;
    return Buffer.concat([
        i8(ascender), i8(descender), u8(ppem),
        i8(0), i8(0), i8(0), i8(0), i8(0), i8(ascender), i8(descender), i8(0), i8(0)
    ]);
}

/**
 * @param strikes [{ ppem, images: [Buffer] }] - the same glyphs in each strike, in the same order
 */
function colorBitmaps(strikes) {
    const glyphCount = strikes[0].images.length;
    const firstGlyph = 1;
    const lastGlyph = glyphCount;

    const dataParts = [u32(0x00030000)];
    let dataLength = 4;

    const sizeRecordsLength = 8 + strikes.length * 48;
    const indexParts = [];
    const sizeRecords = [];
    let indexOffset = sizeRecordsLength;

    for (const strike of strikes) {
        const ppem = strike.ppem;
        const ascender = Math.round(ppem * ASCENDER / UNITS_PER_EM);

        const imageDataOffset = dataLength;
        const offsets = [];
        let glyphOffset = 0;
        for (const image of strike.images) {
            offsets.push(glyphOffset);
            const glyph = Buffer.concat([u8(ppem), u8(ppem), i8(0), i8(ascender), u8(ppem), u32(image.length), image]);
            dataParts.push(glyph);
            dataLength += glyph.length;
            glyphOffset += glyph.length;
        }
        offsets.push(glyphOffset);

        const subTable = Buffer.concat([u16(1), u16(17), u32(imageDataOffset), ...offsets.map(u32)]);
        const subTableArray = Buffer.concat([u16(firstGlyph), u16(lastGlyph), u32(8)]);
        const indexTables = Buffer.concat([subTableArray, subTable]);

        sizeRecords.push(Buffer.concat([
            u32(indexOffset), u32(indexTables.length), u32(1), u32(0),
            lineMetrics(ppem), lineMetrics(ppem),
            u16(firstGlyph), u16(lastGlyph), u8(ppem), u8(ppem), u8(32), i8(1)
        ]));

        indexParts.push(indexTables);
        indexOffset += indexTables.length;
    }

    const cblc = Buffer.concat([u32(0x00030000), u32(strikes.length), ...sizeRecords, ...indexParts]);
    const cbdt = Buffer.concat(dataParts);
    return { cblc, cbdt };
}

/**
 * @param family the name of the font
 * @param strikes [{ ppem, images: [Buffer] }], PNG pictures of ppem x ppem pixels
 * @returns {{ font: Buffer, codePoints: number[] }} the font file, and the code point of each glyph in order
 */
function build(family, strikes) {
    const imageCount = strikes[0].images.length;
    const glyphCount = imageCount + 1;
    const lastCodePoint = FIRST_CODE_POINT + imageCount - 1;
    const bitmaps = colorBitmaps(strikes);

    const tables = [
        ['CBDT', bitmaps.cbdt],
        ['CBLC', bitmaps.cblc],
        ['OS/2', os2(lastCodePoint)],
        ['cmap', cmap(glyphCount)],
        ['head', head()],
        ['hhea', hhea(glyphCount)],
        ['hmtx', hmtx(glyphCount)],
        ['maxp', maxp(glyphCount)],
        ['name', name(family)],
        ['post', post()]
    ];

    const tableCount = tables.length;
    const entrySelector = Math.floor(Math.log2(tableCount));
    const searchRange = Math.pow(2, entrySelector) * 16;
    const header = Buffer.concat([
        u32(0x00010000), u16(tableCount), u16(searchRange), u16(entrySelector), u16(tableCount * 16 - searchRange)
    ]);

    let offset = 12 + tableCount * 16;
    const records = [];
    const bodies = [];
    let headOffset = 0;
    for (const [name, data] of tables) {
        if (name === 'head') {
            headOffset = offset;
        }
        records.push(Buffer.concat([tag(name), u32(checksum(data)), u32(offset), u32(data.length)]));
        const padded = pad4(data);
        bodies.push(padded);
        offset += padded.length;
    }

    const font = Buffer.concat([header, ...records, ...bodies]);
    font.writeUInt32BE((0xB1B0AFBA - checksum(font)) >>> 0, headOffset + 8);

    const codePoints = [];
    for (let i = 0; i < imageCount; i++) {
        codePoints.push(FIRST_CODE_POINT + i);
    }
    return { font, codePoints };
}

module.exports = { build };
