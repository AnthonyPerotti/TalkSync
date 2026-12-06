// Gera dist/TalkSync.exe: um único executável com o Node, o servidor e o site embutidos.
// Uso: npm run build
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIST = process.env.TALKSYNC_DIST ? path.resolve(process.env.TALKSYNC_DIST) : path.join(ROOT, 'dist');
const BUILD = path.join(DIST, 'build');
const exeName = process.platform === 'win32' ? 'TalkSync.exe' : 'TalkSync';
const EXE = path.join(DIST, exeName);

const VERSION = require(path.join(ROOT, 'package.json')).version;

function step(msg) {
  console.log('> ' + msg);
}

// Troca o ícone do Node pelo do TalkSync e preenche nome/versão (Propriedades > Detalhes).
// Precisa acontecer ANTES de injetar o blob.
function setWindowsResources(exePath, version) {
  const ResEdit = require('resedit');
  const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);

  const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(ROOT, 'assets', 'icon.ico')));
  const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  const groupId = groups.length ? groups[0].id : 1;
  const groupLang = groups.length ? groups[0].lang : 1033;
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    res.entries,
    groupId,
    groupLang,
    iconFile.icons.map((i) => i.data)
  );

  const lang = 1033;
  const vi = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0] || ResEdit.Resource.VersionInfo.createEmpty();
  const [ma, mi, pa] = version.split('.').map((n) => Number(n) || 0);
  vi.setFileVersion(ma, mi, pa, 0, lang);
  vi.setProductVersion(ma, mi, pa, 0, lang);
  vi.setStringValues(
    { lang, codepage: 1200 },
    {
      ProductName: 'TalkSync',
      FileDescription: 'TalkSync - intercomunicador na rede local',
      CompanyName: 'TalkSync',
      InternalName: 'TalkSync',
      OriginalFilename: 'TalkSync.exe',
      LegalCopyright: '',
      FileVersion: version,
      ProductVersion: version,
    }
  );
  vi.outputToResourceEntries(res.entries);
  res.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));
}

fs.rmSync(BUILD, { recursive: true, force: true });
fs.mkdirSync(BUILD, { recursive: true });

// 1. junta o servidor e as dependências (ws, selfsigned) num arquivo só
step('Empacotando o servidor (esbuild)');
require('esbuild').buildSync({
  entryPoints: [path.join(ROOT, 'server.js')],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: path.join(BUILD, 'server.cjs'),
  external: ['bufferutil', 'utf-8-validate'], // opcionais do ws
  logLevel: 'warning',
});

// 2. lista os arquivos do site para embutir como "assets"
const assets = {};
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else assets[path.relative(ROOT, full).split(path.sep).join('/')] = full;
  }
})(path.join(ROOT, 'public'));

const seaConfig = {
  main: path.join(BUILD, 'server.cjs'),
  output: path.join(BUILD, 'sea-prep.blob'),
  disableExperimentalSEAWarning: true,
  useCodeCache: false,
  assets,
};
fs.writeFileSync(path.join(BUILD, 'sea-config.json'), JSON.stringify(seaConfig, null, 2));

step(`Gerando o blob (${Object.keys(assets).length} arquivos do site embutidos)`);
execFileSync(process.execPath, ['--experimental-sea-config', path.join(BUILD, 'sea-config.json')], { stdio: 'inherit' });

// 3. copia o node.exe e injeta o blob nele
step('Criando ' + exeName);
try {
  fs.rmSync(EXE, { force: true });
} catch (e) {
  if (e.code === 'EPERM' || e.code === 'EBUSY') {
    console.error(`\n${path.relative(ROOT, EXE)} está aberto. Feche a janela do TalkSync e rode o build de novo.`);
    process.exit(1);
  }
  throw e;
}
fs.copyFileSync(process.execPath, EXE);

if (process.platform === 'win32') {
  step('Aplicando ícone e informações de versão');
  setWindowsResources(EXE, VERSION);
  // remove a assinatura digital do node.exe (fica inválida depois da injeção), se o signtool existir
  try {
    execFileSync('signtool', ['remove', '/s', EXE], { stdio: 'ignore' });
  } catch {
    /* sem signtool: tudo bem, só gera um aviso do postject */
  }
}

const postjectCli = require.resolve('postject/dist/cli.js');
const args = [
  postjectCli,
  EXE,
  'NODE_SEA_BLOB',
  path.join(BUILD, 'sea-prep.blob'),
  '--sentinel-fuse',
  'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
];
if (process.platform === 'darwin') args.push('--macho-segment-name', 'NODE_SEA');
execFileSync(process.execPath, args, { stdio: 'inherit' });

fs.rmSync(BUILD, { recursive: true, force: true });
const mb = (fs.statSync(EXE).size / 1024 / 1024).toFixed(0);
console.log(`\nPronto: ${path.relative(ROOT, EXE)} (${mb} MB)`);
console.log('Basta copiar esse arquivo para o PC que vai ser o servidor e dar dois cliques.');
