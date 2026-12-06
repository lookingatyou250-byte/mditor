// Offline local QA build. Pass a directory containing an extracted official Electron.app.
// Produces a *branded mditor.app*; never launches the dev runtime or publishes a release.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync: exec} = require('node:child_process');
if (process.platform !== 'darwin' || process.arch !== 'arm64' || !process.argv[2]) throw Error('Usage on Apple Silicon: node scripts/package-local-mac.cjs /path/to/extracted/runtime');
const root = path.resolve(__dirname,'..');
const runtime = fs.realpathSync(process.argv[2]);
const pkg = require('../package.json');
const expectedElectron = require('electron/package.json').version;
if(fs.readFileSync(path.join(runtime,'version'),'utf8').trim().replace(/^v/,'') !== expectedElectron) throw Error('Electron version mismatch');
const dir = fs.mkdtempSync(path.join(root,'dist',`local-${pkg.version}-`));
const opts = {cwd:root,stdio:'inherit',env:{...process.env,CSC_IDENTITY_AUTO_DISCOVERY:'false'}};
exec(path.join(root,'node_modules/.bin/electron-builder'),['--mac','dir','--arm64','--publish','never',`--config.electronDist=${runtime}`,`--config.directories.output=${dir}`],opts);
const bundle = path.join(dir,'mac-arm64','mditor.app');
exec('/usr/bin/codesign',['--force','--deep','--sign','-',bundle],opts);
exec('/usr/bin/codesign',['--verify','--deep','--strict',bundle],opts);
console.log(bundle);
