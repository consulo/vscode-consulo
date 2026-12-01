const vscode = require('vscode');
const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const USER_AGENT = 'consulo-vscode';

/**
 * @return the response of the final location, after the redirects; its {@code url} is that location
 */
function request(url, redirects = 0) {
    return new Promise((resolve, reject) => {
        (url.startsWith('http:') ? http : https).get(url, { headers: { 'User-Agent': USER_AGENT } }, response => {
            if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
                response.resume();
                if (redirects > 5) {
                    reject(new Error('too many redirects'));
                    return;
                }
                resolve(request(new URL(response.headers.location, url).toString(), redirects + 1));
                return;
            }
            if (response.statusCode !== 200) {
                response.resume();
                const error = new Error('HTTP ' + response.statusCode + ' from ' + new URL(url).host);
                error.statusCode = response.statusCode;
                reject(error);
                return;
            }
            response.url = url;
            resolve(response);
        }).on('error', reject);
    });
}

async function getText(url) {
    const response = await request(url);
    const chunks = [];
    for await (const chunk of response) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
}

/**
 * Saves a response into a file, telling how much arrived; the file is removed when it fails or is canceled.
 */
function save(response, file, token, onProgress) {
    return new Promise((resolve, reject) => {
        const output = fs.createWriteStream(file);
        let received = 0;
        const cancel = token.onCancellationRequested(() => response.destroy(new Error('canceled')));
        const fail = error => {
            cancel.dispose();
            output.destroy();
            fs.rmSync(file, { force: true });
            reject(error);
        };
        response.on('data', chunk => {
            received += chunk.length;
            onProgress(received);
        });
        response.on('error', fail);
        output.on('error', fail);
        output.on('finish', () => {
            cancel.dispose();
            resolve();
        });
        response.pipe(output);
    });
}

/**
 * Downloads into a file with a progress notification which can be canceled.
 *
 * @param url the location, or an already opened response
 * @return the final location, after the redirects
 */
async function downloadWithProgress(title, url, file, expectedSize) {
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, async (progress, token) => {
        const response = typeof url === 'string' ? await request(url) : url;
        const size = expectedSize || parseInt(response.headers['content-length'] || '0', 10);
        let reported = 0;
        await save(response, file, token, received => {
            const percent = size ? Math.floor(received * 100 / size) : 0;
            const megabytes = Math.floor(received / 1048576);
            if (percent > reported || !size) {
                progress.report({ increment: size ? percent - reported : undefined, message: megabytes + (size ? ' of ' + Math.floor(size / 1048576) : '') + ' MB' });
                reported = percent;
            }
        });
        return response.url;
    });
}

function sha256(file) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        fs.createReadStream(file).on('data', data => hash.update(data)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
    });
}

/**
 * Unpacks a .tar.gz with the tar of the system, a .zip with unzip (tar on Windows, whose bsdtar reads ZIP).
 */
async function unpack(file, directory) {
    fs.mkdirSync(directory, { recursive: true });
    const zip = isZip(file);
    if (zip && process.platform !== 'win32') {
        await run('unzip', ['-q', '-o', file, '-d', directory]);
    }
    else {
        await run('tar', [zip ? '-xf' : '-xzf', file, '-C', directory]);
    }
}

function isZip(file) {
    const header = Buffer.alloc(4);
    const descriptor = fs.openSync(file, 'r');
    try {
        fs.readSync(descriptor, header, 0, 4, 0);
    }
    finally {
        fs.closeSync(descriptor);
    }
    return header[0] === 0x50 && header[1] === 0x4b;
}

function run(command, args) {
    return new Promise((resolve, reject) => {
        const child = childProcess.spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
        let errors = '';
        child.stderr.on('data', data => errors += data.toString());
        child.on('error', error => reject(new Error(command + ' failed to start: ' + error.message)));
        child.on('close', code => code === 0 ? resolve() : reject(new Error(command + ' failed: ' + errors.trim())));
    });
}

/**
 * @return the first directory, breadth first and at most {@code depth} levels down, for which the predicate holds
 */
function findDirectory(directory, depth, predicate) {
    let level = [directory];
    for (let i = 0; i <= depth && level.length > 0; i++) {
        const next = [];
        for (const candidate of level) {
            if (predicate(candidate)) {
                return candidate;
            }
            for (const entry of fs.readdirSync(candidate, { withFileTypes: true })) {
                if (entry.isDirectory()) {
                    next.push(path.join(candidate, entry.name));
                }
            }
        }
        level = next;
    }
    return undefined;
}

module.exports = { request, getText, downloadWithProgress, sha256, unpack, findDirectory };
