const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

let directory;
let log = () => {};
const known = new Map();

/**
 * @returns the name of the editor's own icon (a codicon) an icon of the server is drawn as, from the data-codicon
 * attribute the Codicons icon theme puts on its pictures, or undefined for an icon of the server's own
 */
function codiconOf(svg) {
    const match = /^<svg\b[^>]*\bdata-codicon="([A-Za-z0-9-]+)"/.exec(svg || '');
    return match ? match[1] : undefined;
}

function fileName(key, dark) {
    return key.replace(/[^A-Za-z0-9._-]+/g, '_') + (dark ? '_dark' : '') + '.svg';
}

function init(context, logger) {
    directory = path.join(context.globalStorageUri.fsPath, 'icons');
    fs.mkdirSync(directory, { recursive: true });
    log = logger;
}

/**
 * Makes the icons behind the given keys available as files. A key the cache does not hold yet is asked from the
 * server once; every later use is answered from disk.
 */
async function resolve(keys, request) {
    const missing = [];
    for (const key of new Set(keys)) {
        if (!key || known.has(key)) {
            continue;
        }
        const light = path.join(directory, fileName(key, false));
        const dark = path.join(directory, fileName(key, true));
        if (fs.existsSync(light) && fs.existsSync(dark)) {
            known.set(key, { light: vscode.Uri.file(light), dark: vscode.Uri.file(dark), codicon: codiconOf(fs.readFileSync(light, 'utf8')) });
        }
        else {
            missing.push(key);
        }
    }

    if (missing.length === 0) {
        return;
    }

    const answer = await request('consulo/icons', { keys: missing });
    for (const icon of answer || []) {
        const light = icon.light || icon.dark;
        const dark = icon.dark || icon.light;
        if (!light || !dark) {
            known.set(icon.key, null);
            continue;
        }
        const lightFile = path.join(directory, fileName(icon.key, false));
        const darkFile = path.join(directory, fileName(icon.key, true));
        fs.writeFileSync(lightFile, light);
        fs.writeFileSync(darkFile, dark);
        known.set(icon.key, { light: vscode.Uri.file(lightFile), dark: vscode.Uri.file(darkFile), codicon: codiconOf(light) });
    }
    log('icons: fetched ' + missing.length + ' -> ' + missing.join(', '));
}

/**
 * @returns the light and dark files of an icon resolved earlier, usable as an iconPath, or undefined
 */
function get(key) {
    return known.get(key) || undefined;
}

/**
 * @returns what an icon resolved earlier is drawn with where the editor takes a ThemeIcon too: the editor's own icon when
 * the server's is one of them, else its light and dark files; or undefined
 */
function iconPath(key) {
    const icon = known.get(key);
    if (!icon) {
        return undefined;
    }
    return icon.codicon ? new vscode.ThemeIcon(icon.codicon) : { light: icon.light, dark: icon.dark };
}

module.exports = { init, resolve, get, iconPath, codiconOf };
