"""Match a release archive to the locally packed, reviewed files, before npm publication."""
import hashlib
import json
import sys
import tarfile
from pathlib import Path

def files(path):
    entries = {}
    with tarfile.open(path, "r:gz") as tgz:
        for entry in tgz:
            if not entry.isfile() or entry.name in entries or not entry.name.startswith("package/"):
                raise ValueError("Invalid archive member")
            if entry.size > 16_000_000 or len(entries) > 1000:
                raise ValueError("Archive exceeds expected limits")
            entries[entry.name] = hashlib.sha256(tgz.extractfile(entry).read()).hexdigest()
    return entries

def verify(tag, archive, reference):
    pkg = json.loads(Path('package.json').read_bytes())
    if pkg['name'] != '@fxz729/dsh-paper-workbench' or tag != 'v' + pkg['version']:
        raise ValueError("Tag or package mismatch")
    if pkg['repository']['url'] != 'git+https://github.com/fxz729/dsh-paper-workbench.git':
        raise ValueError("Unexpected repository")
    actual, expected = files(archive), files(reference)
    if actual != expected or not {'package/README.md','package/dist/index.js','package/lib/client.js','package/LICENSE'} <= actual.keys():
        raise ValueError("Release and tag files differ")
    print(f"Verified {len(actual)} package files at {tag}")

if __name__ == '__main__':
    verify(*sys.argv[1:])
