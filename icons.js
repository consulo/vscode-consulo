const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

let directory;
let log = () => {};
const known = new Map();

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
            known.set(key, { light: vscode.Uri.file(light), dark: vscode.Uri.file(dark) });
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
        known.set(icon.key, { light: vscode.Uri.file(lightFile), dark: vscode.Uri.file(darkFile) });
    }
    log('icons: fetched ' + missing.length + ' -> ' + missing.join(', '));
}

/**
 * @returns the light and dark files of an icon resolved earlier, usable as an iconPath, or undefined
 */
function get(key) {
    return known.get(key) || undefined;
}

module.exports = { init, resolve, get };
