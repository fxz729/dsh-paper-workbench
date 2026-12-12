"""Build the Windows kit from the audited package and public files, never from a user profile."""
import hashlib
import json
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parents[1]
out = root / 'release'
manifest = json.loads((out / 'release-manifest.json').read_bytes())
version = manifest['version']
archive = out / manifest['filename']
assert version == json.loads((root/'package.json').read_bytes())['version']
assert hashlib.sha256(archive.read_bytes()).hexdigest() == manifest['sha256']
folder = 'DSH-Paper-Workbench-' + version
target = out / (folder + '-Windows.zip')
with ZipFile(target, 'w', ZIP_DEFLATED) as z:
    for f in [archive, out/'release-manifest.json', root/'README.md', root/'LICENSE', root/'THIRD_PARTY_NOTICES.md']:
        z.write(f, folder + '/' + f.name)
    for rel in ['docs/install.md','docs/zotero.md','docs/configuration.md','docs/usage.md','docs/development.md',
                'docs/release/verification.md','desktop/README.md','CHANGELOG.md','SECURITY.md']:
        z.write(root/rel, folder+'/'+rel)
    for rel in json.loads((root/'screenshots.json').read_bytes()):
        assert rel.startswith('docs/images/') and '..' not in rel
        z.write(root/rel, folder+'/'+rel)
    for name in ['setup.mjs','window-bridge.js','create-preview.mjs','LICENSE-DeepSeek.txt']:
        z.write(root/'desktop'/name, folder+'/tools/'+name)
    z.write(root/'desktop'/'kit.txt',folder+'/0-请先阅读.txt')
    cmd=(root/'desktop'/'Install.cmd').read_text(encoding='ascii')
    for action, name in [('install','Install'),('window','Enable-Window'),('pdf','Prepare-PDF')]:
        z.writestr(folder+'/'+name+'.cmd',cmd.replace('DPR_OPERATION=install','DPR_OPERATION='+action).replace('\n','\r\n'))
with ZipFile(target) as z:
    assert z.testzip() is None
print(target.name, hashlib.sha256(target.read_bytes()).hexdigest())
