/**
 * Writes resources/consulo-logo.ttf: a font with one outline glyph, U+E000, the monochrome Consulo logo of
 * resources/consulo.svg - a rounded square with a bracket inside, drawn with a stroke of 1 in a 16 x 16 box.
 *
 * The extension names it "consulo-logo" (contributes.icons), so it can be shown wherever a named icon is, in the
 * colour of the text around it - the status bar, for one. Run it again after the logo changes:
 *
 *     node scripts/build-logo-font.js
 */

const fs = require('fs');
const path = require('path');

const UNITS_PER_EM = 1024;
// the layout of the editor's own icon font: a glyph fills the em box upwards from the baseline, so the logo sits where
// the other icons of the status bar do
const ASCENDER = UNITS_PER_EM;
const DESCENDER = 0;
const CODE_POINT = 0xE000;
// one unit of the 16 x 16 logo
const SCALE = UNITS_PER_EM / 16;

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

/**
 * A point of the logo, in its 16 x 16 box with y down, as a point of the font, with y up.
 */
function point(x, y, onCurve = true) {
    return { x: Math.round(x * SCALE), y: Math.round((16 - y) * SCALE + DESCENDER), onCurve };
}

/**
 * A rounded rectangle, clockwise on the screen; each corner is one quadratic curve.
 */
function roundedRect(left, top, right, bottom, radius) {
    return [
        point(left + radius, top), point(right - radius, top),
        point(right, top, false), point(right, top + radius),
        point(right, bottom - radius),
        point(right, bottom, false), point(right - radius, bottom),
        point(left + radius, bottom),
        point(left, bottom, false), point(left, bottom - radius),
        point(left, top + radius),
        point(left, top, false)
    ];
}

/**
 * Twice the signed area of the contour, counting its on-curve points; positive when it runs counter-clockwise in the
 * font, with y up.
 */
function area(contour) {
    const points = contour.filter(p => p.onCurve);
    let sum = 0;
    for (let i = 0; i < points.length; i++) {
        const a = points[i];
        const b = points[(i + 1) % points.length];
        sum += a.x * b.y - b.x * a.y;
    }
    return sum;
}

/**
 * TrueType fills what clockwise contours enclose and cuts out what counter-clockwise ones do.
 */
function oriented(contour, filled) {
    const clockwise = area(contour) < 0;
    return clockwise === filled ? contour : [...contour].reverse();
}

// the stroke of 1 around the rounded square x 1.5..14.5, r 3: its outer edge filled, its inner edge cut out
const contours = [
    oriented(roundedRect(1, 1, 15, 15, 3.5), true),
    oriented(roundedRect(2, 2, 14, 14, 2.5), false),
    // the stroke of 1 along M12 4.5 H4.5 v7 H12, with square joins and butt ends
    oriented([point(12, 4), point(4, 4), point(4, 12), point(12, 12), point(12, 11), point(5, 11), point(5, 5), point(12, 5)], true)
];

function glyph(contours) {
    const points = contours.flat();
    const xs = points.map(p => p.x);
    const ys = points.map(p => p.y);
    const endPoints = [];
    let count = 0;
    for (const contour of contours) {
        count += contour.length;
        endPoints.push(count - 1);
    }

    const flags = [];
    const xDeltas = [];
    const yDeltas = [];
    let x = 0;
    let y = 0;
    for (const p of points) {
        flags.push(Buffer.from([p.onCurve ? 1 : 0]));
        xDeltas.push(i16(p.x - x));
        yDeltas.push(i16(p.y - y));
        x = p.x;
        y = p.y;
    }

    return {
        data: Buffer.concat([
            i16(contours.length),
            i16(Math.min(...xs)), i16(Math.min(...ys)), i16(Math.max(...xs)), i16(Math.max(...ys)),
            ...endPoints.map(u16),
            u16(0),
            ...flags, ...xDeltas, ...yDeltas
        ]),
        points: points.length,
        contours: contours.length,
        bounds: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
    };
}

const logo = glyph(contours);
// glyph 0 is .notdef, empty; glyph 1 is the logo
const glyf = pad4(logo.data);
const loca = Buffer.concat([u32(0), u32(0), u32(glyf.length)]);

function head() {
    const [xMin, yMin, xMax, yMax] = logo.bounds;
    return Buffer.concat([
        u32(0x00010000), u32(0x00010000), u32(0), u32(0x5F0F3CF5),
        u16(0x000B), u16(UNITS_PER_EM),
        Buffer.alloc(8), Buffer.alloc(8),
        i16(xMin), i16(yMin), i16(xMax), i16(yMax),
        // style, the smallest readable size, the direction hint, long offsets in loca, the glyph format
        u16(0), u16(8), i16(2), i16(1), i16(0)
    ]);
}

function hhea() {
    return Buffer.concat([
        u32(0x00010000), i16(ASCENDER), i16(DESCENDER), i16(0),
        u16(UNITS_PER_EM), i16(0), i16(0), i16(UNITS_PER_EM),
        i16(1), i16(0), i16(0),
        i16(0), i16(0), i16(0), i16(0),
        i16(0), u16(2)
    ]);
}

function maxp() {
    return Buffer.concat([
        u32(0x00010000), u16(2),
        u16(logo.points), u16(logo.contours), u16(0), u16(0),
        u16(2), u16(0), u16(0), u16(0), u16(0), u16(0), u16(0), u16(0), u16(0)
    ]);
}

function hmtx() {
    return Buffer.concat([u16(UNITS_PER_EM), i16(0), u16(UNITS_PER_EM), i16(logo.bounds[0])]);
}

function os2() {
    return Buffer.concat([
        u16(3), i16(UNITS_PER_EM), u16(400), u16(5), u16(0),
        i16(0), i16(0), i16(0), i16(0), i16(0), i16(0), i16(0), i16(0), i16(0), i16(0),
        i16(0), Buffer.alloc(10),
        u32(0), u32(0), u32(0), u32(0),
        Buffer.from('CNSL', 'ascii'), u16(0x0040), u16(CODE_POINT), u16(CODE_POINT),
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
    return Buffer.concat([u32(0x00030000), u32(0), i16(0), i16(0), u32(0), u32(0), u32(0), u32(0), u32(0)]);
}

function cmap() {
    const segCount = 2;
    const subtable = Buffer.concat([
        u16(4), u16(16 + segCount * 8), u16(0),
        u16(segCount * 2), u16(4), u16(1), u16(0),
        u16(CODE_POINT), u16(0xFFFF),
        u16(0),
        u16(CODE_POINT), u16(0xFFFF),
        u16((1 - CODE_POINT) & 0xFFFF), u16(1),
        u16(0), u16(0)
    ]);
    return Buffer.concat([u16(0), u16(1), u16(3), u16(1), u32(12), subtable]);
}

const tables = [
    ['OS/2', os2()],
    ['cmap', cmap()],
    ['glyf', glyf],
    ['head', head()],
    ['hhea', hhea()],
    ['hmtx', hmtx()],
    ['loca', loca],
    ['maxp', maxp()],
    ['name', name('Consulo Logo')],
    ['post', post()]
];

const entrySelector = Math.floor(Math.log2(tables.length));
const searchRange = Math.pow(2, entrySelector) * 16;
const header = Buffer.concat([
    u32(0x00010000), u16(tables.length), u16(searchRange), u16(entrySelector), u16(tables.length * 16 - searchRange)
]);

let offset = 12 + tables.length * 16;
const records = [];
const bodies = [];
let headOffset = 0;
for (const [tableName, data] of tables) {
    if (tableName === 'head') {
        headOffset = offset;
    }
    records.push(Buffer.concat([Buffer.from(tableName, 'ascii'), u32(checksum(data)), u32(offset), u32(data.length)]));
    const padded = pad4(data);
    bodies.push(padded);
    offset += padded.length;
}

const font = Buffer.concat([header, ...records, ...bodies]);
font.writeUInt32BE((0xB1B0AFBA - checksum(font)) >>> 0, headOffset + 8);

const target = path.join(__dirname, '..', 'resources', 'consulo-logo.ttf');
fs.writeFileSync(target, font);
console.log('wrote ' + target + ' (' + font.length + ' bytes)');
