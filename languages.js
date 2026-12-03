const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const iconFont = require('./iconFont');

const GENERATED_NAME = 'consulo-languages';
const GENERATED_PUBLISHER = 'consulo';
const GENERATED_ID = GENERATED_PUBLISHER + '.' + GENERATED_NAME;
const FONT_ID = 'consulo-icons';
const STRIKES = [16, 32];
const PORTION = 200;
const MAX_GLYPHS = 6000;
const GENERATOR_VERSION = 4;
const THEMES = [
    { id: 'consulo-icons-dark', label: 'Consulo Icons (Dark)', dark: true },
    { id: 'consulo-icons-light', label: 'Consulo Icons (Light)', dark: false }
];

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(buffer) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < buffer.length; i++) {
        crc = CRC_TABLE[(crc ^ buffer[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
}

/**
 * Writes a zip archive with stored (uncompressed) entries. A .vsix is such an archive.
 */
function zip(entries) {
    const parts = [];
    const central = [];
    let offset = 0;

    for (const entry of entries) {
        const name = Buffer.from(entry.name, 'utf8');
        const data = entry.data;
        const crc = crc32(data);

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x0800, 6);
        local.writeUInt16LE(0, 8);
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(0x21, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(name.length, 26);
        local.writeUInt16LE(0, 28);
        parts.push(local, name, data);

        const header = Buffer.alloc(46);
        header.writeUInt32LE(0x02014b50, 0);
        header.writeUInt16LE(20, 4);
        header.writeUInt16LE(20, 6);
        header.writeUInt16LE(0x0800, 8);
        header.writeUInt16LE(0, 10);
        header.writeUInt16LE(0, 12);
        header.writeUInt16LE(0x21, 14);
        header.writeUInt32LE(crc, 16);
        header.writeUInt32LE(data.length, 20);
        header.writeUInt32LE(data.length, 24);
        header.writeUInt16LE(name.length, 28);
        header.writeUInt32LE(offset, 42);
        central.push(header, name);

        offset += local.length + name.length + data.length;
    }

    const centralSize = central.reduce((size, part) => size + part.length, 0);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(offset, 16);

    return Buffer.concat([...parts, ...central, end]);
}

function languageId(fileType) {
    return 'consulo-' + fileType.id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * The name an icon of the server is known by in the editor: usable wherever a named icon is, as $(name).
 */
function iconName(key) {
    const [group, image] = key.split('@');
    const short = group.split('.').pop().replace(/IconGroup$/, '').replace(/[^A-Za-z0-9]+/g, '').toLowerCase() || 'icons';
    const id = image.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
    return 'consulo-' + short + '-' + id;
}

/**
 * Builds, for one colour scheme, a font whose glyphs are the icons of the server, and the theme that draws with
 * them: each named icon, and the editor's own icon for every kind of symbol the server has an icon for.
 */
function buildIconTheme(theme, icons, entries) {
    const scheme = theme.dark ? 'dark' : 'light';
    const keys = icons.keys.filter(key => {
        const picture = icons.pictures.get(key);
        return picture && STRIKES.every(size => picture[size] && picture[size][scheme]);
    }).slice(0, MAX_GLYPHS);
    if (keys.length === 0) {
        return undefined;
    }

    const strikes = STRIKES.map(size => ({
        ppem: size,
        images: keys.map(key => Buffer.from(icons.pictures.get(key)[size][scheme], 'base64'))
    }));
    const built = iconFont.build('Consulo Icons', strikes);

    const characters = new Map();
    keys.forEach((key, index) => characters.set(key, '\\' + built.codePoints[index].toString(16).toUpperCase()));

    const iconDefinitions = {};
    for (const key of keys) {
        iconDefinitions[icons.names.get(key)] = { fontCharacter: characters.get(key), fontId: FONT_ID };
    }
    for (const symbol of icons.symbols) {
        if (characters.has(symbol.key)) {
            iconDefinitions[symbol.symbol] = { fontCharacter: characters.get(symbol.key), fontId: FONT_ID };
        }
    }

    const fontFile = theme.id + '.ttf';
    const definition = {
        fonts: [{ id: FONT_ID, src: [{ path: './' + fontFile, format: 'truetype' }], weight: 'normal', style: 'normal' }],
        iconDefinitions
    };
    entries.push({ name: 'extension/' + fontFile, data: built.font });
    entries.push({ name: 'extension/' + theme.id + '.json', data: Buffer.from(JSON.stringify(definition), 'utf8') });
    return { fontFile, characters };
}

function build(fileTypes, icons, hash) {
    const entries = [];
    const languages = [];
    const productIconThemes = [];
    const contributedIcons = {};

    for (const theme of THEMES) {
        const built = buildIconTheme(theme, icons, entries);
        if (!built) {
            continue;
        }
        productIconThemes.push({ id: theme.id, label: theme.label, path: './' + theme.id + '.json' });

        if (theme.dark) {
            for (const [key, character] of built.characters) {
                contributedIcons[icons.names.get(key)] = {
                    description: 'Consulo ' + key,
                    default: { fontPath: './' + built.fontFile, fontCharacter: character }
                };
            }
        }
    }

    for (const fileType of fileTypes) {
        const id = languageId(fileType);
        const language = { id, aliases: [fileType.name] };
        if (fileType.extensions.length > 0) {
            language.extensions = fileType.extensions;
        }
        if (fileType.filenames.length > 0) {
            language.filenames = fileType.filenames;
        }
        if (fileType.patterns.length > 0) {
            language.filenamePatterns = fileType.patterns;
        }

        const light = fileType.iconLight || fileType.iconDark;
        const dark = fileType.iconDark || fileType.iconLight;
        if (light && dark) {
            entries.push({ name: 'extension/icons/' + id + '.svg', data: Buffer.from(light, 'utf8') });
            entries.push({ name: 'extension/icons/' + id + '_dark.svg', data: Buffer.from(dark, 'utf8') });
            language.icon = { light: './icons/' + id + '.svg', dark: './icons/' + id + '_dark.svg' };
        }
        languages.push(language);
    }

    const version = '1.0.' + Math.floor(Date.now() / 1000);
    const manifest = {
        name: GENERATED_NAME,
        displayName: 'Consulo Languages (generated)',
        description: 'File types and icons of the Consulo plugins installed on this machine. Generated, do not edit.',
        publisher: GENERATED_PUBLISHER,
        version,
        engines: { vscode: '^1.80.0' },
        consuloHash: hash,
        contributes: {
            languages,
            breakpoints: languages.map(language => ({ language: language.id })),
            // the debugger of the Consulo extension takes these languages: F5 in their files runs it
            debuggers: [{ type: 'consulo', languages: languages.map(language => language.id) }],
            productIconThemes,
            icons: contributedIcons
        }
    };

    const vsixManifest = '<?xml version="1.0" encoding="utf-8"?>\n'
        + '<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">\n'
        + '  <Metadata>\n'
        + '    <Identity Language="en-US" Id="' + GENERATED_NAME + '" Version="' + version + '" Publisher="' + GENERATED_PUBLISHER + '"/>\n'
        + '    <DisplayName>Consulo Languages (generated)</DisplayName>\n'
        + '    <Description xml:space="preserve">File types and icons of the installed Consulo plugins.</Description>\n'
        + '  </Metadata>\n'
        + '  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>\n'
        + '  <Dependencies/>\n'
        + '  <Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/></Assets>\n'
        + '</PackageManifest>\n';

    const contentTypes = '<?xml version="1.0" encoding="utf-8"?>\n'
        + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        + '<Default Extension=".json" ContentType="application/json"/>'
        + '<Default Extension=".svg" ContentType="image/svg+xml"/>'
        + '<Default Extension=".ttf" ContentType="application/x-font-ttf"/>'
        + '<Default Extension=".vsixmanifest" ContentType="text/xml"/>'
        + '</Types>\n';

    entries.unshift(
        { name: 'extension.vsixmanifest', data: Buffer.from(vsixManifest, 'utf8') },
        { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
        { name: 'extension/package.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') }
    );
    return zip(entries);
}

/**
 * Asks the server for every icon as pictures, in each size the font holds. That is a lot of data, so it is asked in
 * portions.
 */
async function loadPictures(keys, request, log) {
    const pictures = new Map();
    for (const size of STRIKES) {
        for (let start = 0; start < keys.length; start += PORTION) {
            const portion = keys.slice(start, start + PORTION);
            const answer = await request('consulo/icons', { keys: portion, pngSize: size, pngOnly: true }) || [];
            for (const icon of answer) {
                if (!pictures.has(icon.key)) {
                    pictures.set(icon.key, {});
                }
                pictures.get(icon.key)[size] = { light: icon.lightPng, dark: icon.darkPng };
            }
        }
        log('languages: fetched ' + keys.length + ' icons at ' + size + ' px');
    }
    return pictures;
}

function nameIcons(keys) {
    const names = new Map();
    const used = new Set();
    for (const key of keys) {
        let name = iconName(key);
        for (let i = 2; used.has(name); i++) {
            name = iconName(key) + '-' + i;
        }
        used.add(name);
        names.set(key, name);
    }
    return names;
}

/**
 * Makes the editor know the file types of the server: asks for them, and when they differ from what is installed,
 * generates an extension that declares them with their icons, installs it and reloads the window.
 */
async function sync(context, request, log) {
    const fileTypes = await request('consulo/fileTypes', null);
    if (!fileTypes || fileTypes.length === 0) {
        return;
    }

    const symbols = await request('consulo/symbolIcons', null) || [];
    const keys = await request('consulo/iconKeys', null) || [];
    const hash = crypto.createHash('sha1').update(JSON.stringify([GENERATOR_VERSION, fileTypes, symbols, keys])).digest('hex');
    const installed = vscode.extensions.getExtension(GENERATED_ID);
    if (installed && installed.packageJSON.consuloHash === hash) {
        log('languages: ' + fileTypes.length + ' file types, ' + keys.length + ' icons, up to date');
        return;
    }

    const icons = { keys, symbols, names: nameIcons(keys), pictures: await loadPictures(keys, request, log) };

    const directory = context.globalStorageUri.fsPath;
    fs.mkdirSync(directory, { recursive: true });
    const vsix = path.join(directory, GENERATED_NAME + '.vsix');
    const archive = build(fileTypes, icons, hash);
    fs.writeFileSync(vsix, archive);
    log('languages: built ' + Math.round(archive.length / 1024) + ' KB');

    await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(vsix));
    log('languages: installed ' + fileTypes.length + ' file types and ' + keys.length + ' icons');

    if (vscode.workspace.getConfiguration('consulo').get('languages.autoReload', false)) {
        await vscode.commands.executeCommand('workbench.action.reloadWindow');
        return;
    }

    const reload = 'Reload Window';
    const answer = await vscode.window.showInformationMessage('Consulo file types changed. Reload to apply them.', reload);
    if (answer === reload) {
        await vscode.commands.executeCommand('workbench.action.reloadWindow');
    }
}

module.exports = { sync, iconName };
