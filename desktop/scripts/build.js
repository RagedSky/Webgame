'use strict';
/* Baut die Windows-Version (x64) nach desktop/dist/:
     · Aetherfall-Dungeons-<Version>-portable.exe   eine Datei, ohne Installation
     · Aetherfall-Dungeons-<Version>-Setup.exe      Installationsprogramm (Startmenü, Deinstallation; nur unter Windows/Wine)
   Die Versionsnummer ist GAME_VERSION aus play/index.html.
   Aufruf: npm run build            beide Dateien
           npm run build -- --dir   nur der entpackte Programmordner (dist/win-unpacked/), z. B. zum Testen */
const { spawnSync } = require('child_process');
const builder = require('electron-builder');
const prepare = require('./prepare');

const { version } = prepare();
const dirOnly = process.argv.includes('--dir');
// Das Installationsprogramm lässt sich nur unter Windows bauen (oder mit Wine); die portable Datei überall.
const canNsis = process.platform === 'win32' || spawnSync('wine', ['--version'], { stdio: 'ignore' }).status === 0;
const targets = dirOnly ? ['dir'] : canNsis ? ['portable', 'nsis'] : ['portable'];
if (!dirOnly && !canNsis) console.log('Hinweis: ohne Windows/Wine wird nur die portable Datei gebaut (kein Setup).');

builder.build({
  targets: builder.Platform.WINDOWS.createTarget(targets, builder.Arch.x64),
  publish: 'never',
  config: {
    appId: 'com.aetherfallroe.dungeons',
    productName: 'Aetherfall Dungeons',
    copyright: 'RagedSky',
    extraMetadata: { version },
    directories: { output: 'dist' },
    files: ['main.js', 'game/**/*'],
    electronLanguages: ['de', 'en-US', 'en-GB'],
    win: { icon: '../assets/img/icon-512.png' },
    // Die portable Datei entpackt sich bei jedem Start in den Temp-Ordner; das Startbild überbrückt die Wartezeit.
    portable: { artifactName: 'Aetherfall-Dungeons-${version}-portable.${ext}', splashImage: 'build/splash.bmp' },
    nsis: {
      artifactName: 'Aetherfall-Dungeons-${version}-Setup.${ext}',
      oneClick: false, allowToChangeInstallationDirectory: true, shortcutName: 'Aetherfall Dungeons',
      deleteAppDataOnUninstall: false, // Spielstände des Gastmodus bleiben bei einer Deinstallation erhalten
    },
  },
}).then(files => {
  for (const f of files) console.log('gebaut:', f);
}).catch(e => { console.error(e); process.exit(1); });
