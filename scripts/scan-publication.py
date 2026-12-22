#!/usr/bin/env python3
"""Scan exactly the tracked/nonignored publication candidate, without printing matches."""
import pathlib
import shutil
import subprocess
import tempfile

root = pathlib.Path(__file__).resolve().parent.parent
files = subprocess.check_output(['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], cwd=root).split(b'\0')
scanner = root / '.tools/bin/gitleaks'
with tempfile.TemporaryDirectory(prefix='publication-', dir=root / '.tools') as directory:
    export = pathlib.Path(directory)
    count = 0
    for raw in sorted(set(files)):
        if not raw:
            continue
        relative = pathlib.Path(raw.decode())
        source = root / relative
        if not source.exists():
            continue
        if source.is_symlink() or not source.is_file() or source.resolve() != source:
            raise SystemExit('Publication candidate contains a link or unsupported file')
        target = export / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        count += 1
    subprocess.run([str(scanner), 'dir', str(export), '--redact', '--no-banner'], check=True, cwd=root)
    print(f'Scanned {count} publication candidate files.')
subprocess.run([str(scanner), 'git', '.', '--log-opts=--all', '--redact', '--no-banner'], check=True, cwd=root)
