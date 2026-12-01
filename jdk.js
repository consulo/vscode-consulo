const vscode = require('vscode');
const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const download = require('./download');

const REQUIRED_VERSION = 25;
const ENVIRONMENT_VARIABLE = 'CONSULO_LSP_SERVER_JDK';
const MANAGED_JDK_KEY = 'consulo.jdk.managedHome';
const ADOPTIUM_ASSETS = 'https://api.adoptium.net/v3/assets/latest/' + REQUIRED_VERSION + '/hotspot';

const JAVA_BINARY = process.platform === 'win32' ? 'java.exe' : 'java';

/**
 * Finds a JDK the server runs on: the first of the setting, the environment variable, the JDK the extension downloaded,
 * JAVA_HOME and the java on the PATH which is new enough. When there is none, offers to download one.
 *
 * @return the java executable, or undefined when there is none and none was downloaded
 */
async function resolveJava(context, configuration, log) {
    const candidates = [
        { source: 'the setting "consulo.server.java"', value: configuration.get('server.java', '') },
        { source: 'the environment variable ' + ENVIRONMENT_VARIABLE, value: process.env[ENVIRONMENT_VARIABLE] },
        { source: 'the JDK downloaded by the extension', value: context.globalState.get(MANAGED_JDK_KEY, '') },
        { source: 'JAVA_HOME', value: process.env.JAVA_HOME },
        { source: 'the PATH', value: 'java' }
    ].filter(candidate => candidate.value);

    const rejected = [];
    for (const candidate of candidates) {
        const java = toJavaExecutable(candidate.value);
        const probe = await probeJava(java);
        if (probe && probe.version >= REQUIRED_VERSION) {
            log('java ' + probe.version + ' (' + probe.vendor + ') from ' + candidate.source + ': ' + probe.home);
            return java;
        }
        rejected.push(candidate.source + ': ' + (probe ? 'Java ' + probe.version : 'no Java found'));
        log('java from ' + candidate.source + ' rejected: ' + (probe ? 'version ' + probe.version : 'not runnable') + ' (' + java + ')');
    }

    return askForJdk(context, log, rejected);
}

/**
 * @param value a java executable, or the home of a JDK
 */
function toJavaExecutable(value) {
    if (value === 'java') {
        return value;
    }
    const candidates = [
        path.join(value, 'bin', JAVA_BINARY),
        path.join(value, 'Contents', 'Home', 'bin', JAVA_BINARY)
    ];
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }
    return value;
}

/**
 * Asks the JVM itself for its properties: the version number is read from java.specification.version, which is a plain
 * number since Java 9 (1.8 and older fail the check).
 *
 * @return { version, home, vendor } or undefined when it does not run
 */
function probeJava(java) {
    return new Promise(resolve => {
        let output = '';
        let child;
        try {
            child = childProcess.spawn(java, ['-XshowSettings:properties', '-version'], { stdio: ['ignore', 'pipe', 'pipe'] });
        }
        catch (error) {
            resolve(undefined);
            return;
        }
        const timer = setTimeout(() => child.kill(), 10000);
        child.stdout.on('data', data => output += data.toString());
        child.stderr.on('data', data => output += data.toString());
        child.on('error', () => {
            clearTimeout(timer);
            resolve(undefined);
        });
        child.on('close', code => {
            clearTimeout(timer);
            const property = name => {
                const match = new RegExp('^\\s*' + name.replace(/\./g, '\\.') + ' = (.*)$', 'm').exec(output);
                return match ? match[1].trim() : undefined;
            };
            const specification = property('java.specification.version');
            if (code !== 0 || !specification) {
                resolve(undefined);
                return;
            }
            const version = specification.startsWith('1.') ? parseInt(specification.substring(2), 10) : parseInt(specification, 10);
            resolve({ version, home: property('java.home'), vendor: property('java.vendor') });
        });
    });
}

async function askForJdk(context, log, rejected) {
    const download = 'Download Temurin JDK ' + REQUIRED_VERSION;
    const choose = 'Choose a JDK…';
    const answer = await vscode.window.showWarningMessage(
        'The Consulo LSP server requires JDK ' + REQUIRED_VERSION + ' or newer.',
        {
            modal: true,
            detail: 'Eclipse Temurin JDK ' + REQUIRED_VERSION + ' (about 140 MB) will be downloaded from adoptium.net into the storage of the '
                + 'extension. Or choose a JDK, or set the environment variable ' + ENVIRONMENT_VARIABLE + ' to the home of one and '
                + 'restart.\n\nChecked: ' + (rejected.length > 0 ? rejected.join('; ') : 'nothing')
        },
        download,
        choose
    );

    if (answer === download) {
        try {
            const home = await downloadJdk(context, log);
            await context.globalState.update(MANAGED_JDK_KEY, home);
            return toJavaExecutable(home);
        }
        catch (error) {
            log('the JDK was not downloaded: ' + error.message);
            vscode.window.showErrorMessage('Consulo: the JDK was not downloaded: ' + error.message);
            return undefined;
        }
    }

    if (answer === choose) {
        const picked = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Use this JDK',
            title: 'The home of a JDK ' + REQUIRED_VERSION + ' or newer'
        });
        if (!picked || picked.length === 0) {
            return undefined;
        }
        const java = toJavaExecutable(picked[0].fsPath);
        const probe = await probeJava(java);
        if (!probe || probe.version < REQUIRED_VERSION) {
            vscode.window.showErrorMessage('Consulo: ' + picked[0].fsPath + ' is not a JDK ' + REQUIRED_VERSION + ' or newer'
                + (probe ? ' (it is Java ' + probe.version + ')' : '') + '.');
            return undefined;
        }
        await vscode.workspace.getConfiguration('consulo').update('server.java', picked[0].fsPath, vscode.ConfigurationTarget.Global);
        return java;
    }
    return undefined;
}

/**
 * Downloads the newest Temurin JDK of the required version for this system, checks its checksum and unpacks it into the
 * storage of the extension.
 *
 * @return the home of the JDK
 */
async function downloadJdk(context, log) {
    const os = { linux: 'linux', darwin: 'mac', win32: 'windows' }[process.platform];
    const architecture = { x64: 'x64', arm64: 'aarch64' }[process.arch];
    if (!os || !architecture) {
        throw new Error('there is no Temurin JDK for ' + process.platform + '/' + process.arch);
    }

    const assets = JSON.parse(await download.getText(ADOPTIUM_ASSETS + '?os=' + os + '&architecture=' + architecture + '&image_type=jdk'));
    const binary = assets && assets[0] && assets[0].binary;
    const archive = binary && binary.package;
    if (!archive || !archive.link || !archive.checksum) {
        throw new Error('adoptium.net has no JDK ' + REQUIRED_VERSION + ' for ' + os + '/' + architecture);
    }
    const release = assets[0].release_name || assets[0].version && assets[0].version.semver || String(REQUIRED_VERSION);
    log('downloading ' + archive.name + ' (' + release + ') from ' + archive.link);

    const root = path.join(context.globalStorageUri.fsPath, 'jdk');
    const target = path.join(root, release.replace(/[^\w.+-]/g, '_'));
    const file = path.join(root, archive.name);
    fs.mkdirSync(root, { recursive: true });

    await download.downloadWithProgress('Consulo: downloading ' + release, archive.link, file, archive.size);
    try {
        if (await download.sha256(file) !== archive.checksum.toLowerCase()) {
            throw new Error('the checksum of ' + archive.name + ' does not match');
        }
        fs.rmSync(target, { recursive: true, force: true });
        await download.unpack(file, target);
    }
    finally {
        fs.rmSync(file, { force: true });
    }

    const home = download.findDirectory(target, 4, directory => fs.existsSync(path.join(directory, 'bin', JAVA_BINARY)));
    if (!home) {
        throw new Error('the downloaded archive has no JDK in it');
    }
    log('the JDK is unpacked into ' + home);
    return home;
}

module.exports = { resolveJava, probeJava, toJavaExecutable, REQUIRED_VERSION };
