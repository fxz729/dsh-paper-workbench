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
    for rel in ['desktop/README.md','CHANGELOG.md','SECURITY.md','CONTRIBUTING.md','marketplace/SUBMISSION.md','lib/workbench.png']:
        z.write(root/rel, folder+'/'+rel)
    # Community markets require a shortlist. The offline kit needs every image
    # referenced by the manual, including those outside the market gallery.
    for file in sorted((root/'docs').rglob('*')):
        if file.is_file() and file.suffix.lower() in ('.md','.png') and not file.is_symlink():
            z.write(file, folder+'/'+file.relative_to(root).as_posix())
    for name in ['setup.mjs','window-repair.mjs','window-bridge.js','create-preview.mjs','LICENSE-DeepSeek.txt']:
        z.write(root/'desktop'/name, folder+'/tools/'+name)
    z.write(root/'desktop'/'kit.txt',folder+'/0-请先阅读.txt')
    cmd=(root/'desktop'/'Install.cmd').read_text(encoding='ascii')
    for action, name in [('install','Install'),('window','Enable-Window'),('pdf','Prepare-PDF')]:
        z.writestr(folder+'/'+name+'.cmd',cmd.replace('DPR_OPERATION=install','DPR_OPERATION='+action).replace('\n','\r\n'))
    repair=(root/'desktop'/'Window-Operation.cmd').read_text(encoding='ascii')
    for action,name in [('install','Install-in-Place'),('restore','Restore-Window')]:
        z.writestr(folder+'/'+name+'.cmd',repair.replace('DPR_REPAIR_ACTION=install','DPR_REPAIR_ACTION='+action).replace('\n','\r\n'))
with ZipFile(target) as z:
    assert z.testzip() is None
print(target.name, hashlib.sha256(target.read_bytes()).hexdigest())
