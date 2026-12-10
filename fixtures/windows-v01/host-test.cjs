/** @file VS Code's isolated extensionTestsPath entry; no workspace command or product extension activation. */
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

/** VS Code invokes this entry only in a dedicated development host. Refuse ordinary or remote windows. */
exports.run = async function run() {
    const vs = require('vscode');
    const dir = process.env.V01_FIXTURE_ROOT;
    const folder = vs.workspace.workspaceFolders?.[0]?.uri;
    if (process.platform !== 'win32' || !dir || vs.env.remoteName || folder?.scheme !== 'file' ||
        path.relative(dir, folder.fsPath) !== 'empty workspace' || vs.workspace.workspaceFolders.length !== 1) {
        throw Error('V01 requires its isolated local Windows workspace');
    }
    const report = {status:'fail',platform:process.platform,arch:process.arch,windowsRelease:os.release(),
        vscode:vs.version,node:process.versions.node,electron:process.versions.electron || null};
    try {
        await require('./check.cjs').runCases(dir,'windows-extension-host',vs);
        report.status='pass';
    } catch (error) {
        // runCases emits fixed stage names only. Never forward stdout, argv or the process environment.
        report.stage = /^(?:Windows launch matrix|refused stop \(injected\)|MCP initialize\/ping\/list\/EOF): (?:[A-Z0-9_]+|(?:exe|ps1|cmd|bat) (?:version|stdio\/lifecycle))$/.test(error.message) ? error.message : 'HOST_CHECK_FAILED';
        throw Error(report.stage);
    } finally {
        await fs.writeFile(path.join(dir,'host-result.json'),JSON.stringify(report),{flag:'wx'});
    }
};
