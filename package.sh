#!/usr/bin/env bash

set -euo pipefail

r4_project_root="$(cd -- "$(dirname -- "$0")" && pwd -P)"
if command -v cygpath >/dev/null 2>&1; then
    r4_project_root="$(cygpath -m "$r4_project_root")"
fi

r4_package_python=""
for r4_candidate in python python3; do
    r4_candidate_path="$(command -v "$r4_candidate" || true)"
    if [[ -n "$r4_candidate_path" && "$r4_candidate_path" != *Microsoft/WindowsApps/* ]] \
        && "$r4_candidate_path" -c 'import sys; sys.exit(sys.version_info < (3, 8))' >/dev/null 2>&1; then
        r4_package_python="$r4_candidate_path"
        break
    fi
done

if [[ -z "$r4_package_python" ]]; then
    printf '%s\n' 'Per creare il pacchetto serve Python 3.8 o successivo, senza librerie aggiuntive.' >&2
    exit 1
fi

exec "$r4_package_python" - "$r4_project_root" "$@" <<'PYTHON'
import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import sys
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(sys.argv[1]).resolve()
parser = argparse.ArgumentParser(description="Crea un pacchetto R4 Insurance senza dati operativi.")
parser.add_argument("--with-build", action="store_true", help="Include gli asset compilati e le librerie OCR/PDF; richiede una build completa.")
parser.add_argument("--output", type=Path, help="Percorso ZIP esterno al progetto; il file deve essere nuovo.")
options = parser.parse_args(sys.argv[2:])

source_directories = (
    "app", "bootstrap", "config", "lang", "public", "resources", "routes", "scripts",
    "database/factories", "database/migrations", "database/seeders",
)
generated_public_directories = ("public/build", "public/vendor/ocr", "public/vendor/pdfjs")
root_files = (
    "artisan", "composer.json", "composer.lock", "package.json", "package-lock.json",
    "vite.config.js", "postcss.config.js", "package.sh", ".env.example", ".gitignore",
    ".gitattributes", "README.md", "LICENSE",
)
storage_directories = (
    "storage", "storage/app", "storage/app/private", "storage/app/attachments", "storage/app/public",
    "storage/framework", "storage/framework/cache", "storage/framework/cache/data",
    "storage/framework/sessions", "storage/framework/testing", "storage/framework/views", "storage/logs",
)
placeholder_files = tuple(directory + "/.gitignore" for directory in storage_directories) + ("bootstrap/cache/.gitignore",)
excluded_directories = {".git", ".aws", ".codex", ".agents", "node_modules", "__pycache__"}
excluded_suffixes = (
    ".sqlite", ".sqlite3", ".db", ".sql", ".sql.gz", ".sql.zip", ".sql.xz", ".log",
    ".bak", ".backup", ".old", ".orig", ".tmp", ".pyc", ".pyo", ".zip", ".7z", ".rar",
)
files = {}


def linked(path):
    # Esclude link e junction senza scambiare i segnaposto OneDrive per collegamenti esterni.
    return path.is_symlink() or getattr(path.lstat(), "st_reparse_tag", 0) in (0xA0000003, 0xA000000C)


def safe_path(relative):
    current = root
    for part in relative.parts:
        current = current / part
        if not current.exists() and not current.is_symlink():
            return False
        if linked(current):
            return False
    return True


def excluded(relative):
    parts = relative.parts
    name = relative.name.lower()
    text = relative.as_posix()
    if any(part.lower() in excluded_directories for part in parts):
        return True
    allowed_hidden = ("public/.htaccess", "public/build/.vite", "public/build/.vite/manifest.json")
    if any(part.startswith(".") for part in parts) and text not in allowed_hidden:
        return True
    if text == "public/hot" or text.startswith(("public/storage/", "bootstrap/cache/")):
        return True
    if text in ("public/storage", "bootstrap/cache"):
        return True
    if not options.with_build and any(text == directory or text.startswith(directory + "/") for directory in generated_public_directories):
        return True
    return name.startswith(".env") or name.endswith(excluded_suffixes)


def add_file(relative, explicit=False):
    if not safe_path(relative):
        return
    source = root / relative
    if source.is_file() and (explicit or not excluded(relative)):
        files[relative.as_posix()] = source


def collect():
    for name in root_files:
        add_file(Path(name), explicit=True)
    for name in source_directories:
        relative = Path(name)
        base = root / relative
        if not safe_path(relative) or not base.is_dir():
            continue
        for directory, children, names in os.walk(base, followlinks=False):
            current = Path(directory)
            children[:] = sorted(
                child for child in children
                if not linked(current / child) and not excluded((current / child).relative_to(root))
            )
            for filename in sorted(names):
                add_file((current / filename).relative_to(root))
    for name in placeholder_files:
        add_file(Path(name), explicit=True)
    required = (
        "artisan", "composer.json", "composer.lock", "package.json", "package-lock.json",
        "vite.config.js", "postcss.config.js", ".env.example", "bootstrap/app.php", "public/index.php",
        "scripts/prepare-ocr.mjs", "scripts/prepare-excel.mjs", "scripts/prepare-pdf.mjs",
        "scripts/sign-document.mjs",
    ) + placeholder_files
    missing = [name for name in required if name not in files]
    if missing:
        raise ValueError("File necessari mancanti o collegati simbolicamente: " + ", ".join(missing))
    if options.with_build:
        vendor_files = (
            "public/vendor/ocr/worker.min.js", "public/vendor/ocr/lang/ita.traineddata.gz",
            "public/vendor/ocr/core/LICENSE", "public/vendor/pdfjs/LICENSE",
        ) + tuple(
            "public/vendor/ocr/core/tesseract-core" + variant + extension
            for variant in ("", "-lstm", "-simd", "-simd-lstm", "-relaxedsimd", "-relaxedsimd-lstm")
            for extension in (".wasm", ".wasm.js")
        )
        missing_vendor = [name for name in vendor_files if name not in files]
        pdf_directories = ("cmaps", "standard_fonts", "wasm", "images")
        missing_vendor += [
            "public/vendor/pdfjs/" + directory
            for directory in pdf_directories
            if not any(name.startswith("public/vendor/pdfjs/" + directory + "/") for name in files)
        ]
        if missing_vendor:
            raise ValueError("Librerie OCR/PDF mancanti: eseguire la build prima di usare --with-build.")
        manifest_name = "public/build/.vite/manifest.json" if "public/build/.vite/manifest.json" in files else "public/build/manifest.json"
        if manifest_name not in files:
            raise ValueError("Manifest Vite mancante: eseguire la build prima di usare --with-build.")
        manifest = json.loads(files[manifest_name].read_text(encoding="utf-8"))
        if not isinstance(manifest, dict) or not all(name in manifest for name in ("resources/css/app.css", "resources/js/app.js")):
            raise ValueError("Manifest Vite non valido o privo degli ingressi dell'applicazione.")
        for entry in manifest.values():
            if not isinstance(entry, dict) or not isinstance(entry.get("file"), str):
                raise ValueError("Voce del manifest Vite non valida.")
            groups = [entry.get(name, []) for name in ("css", "assets", "imports", "dynamicImports")]
            if any(not isinstance(group, list) for group in groups):
                raise ValueError("Riferimenti del manifest Vite non validi.")
            css, assets, imports, dynamic_imports = groups
            for asset in [entry["file"], *css, *assets]:
                if (
                    not isinstance(asset, str) or "\\" in asset or ":" in asset
                    or Path(asset).is_absolute() or ".." in Path(asset).parts
                    or "public/build/" + asset not in files
                ):
                    raise ValueError("Il manifest Vite contiene asset mancanti o percorsi non ammessi.")
            if any(dependency not in manifest for dependency in imports + dynamic_imports):
                raise ValueError("Il manifest Vite contiene riferimenti incompleti.")


output = options.output or root.parent / ("r4-insurance-" + datetime.now().strftime("%Y%m%d%H%M%S%f") + ".zip")
output = output.expanduser().resolve()
created = False
try:
    if output == root or root in output.parents:
        raise ValueError("Salvare il pacchetto fuori dalla cartella del progetto.")
    if output.suffix.lower() != ".zip" or not output.parent.is_dir() or output.exists():
        raise ValueError("Scegliere un nuovo file .zip in una cartella esistente.")
    collect()
    with output.open("xb") as handle:
        created = True
        with ZipFile(handle, "w", compression=ZIP_DEFLATED, compresslevel=6) as archive:
            for name, source in sorted(files.items()):
                if not safe_path(Path(name)):
                    raise ValueError("Un file da includere è stato rimosso o sostituito con un collegamento.")
                archive.write(source, name)
    with ZipFile(output) as archive:
        if set(archive.namelist()) != set(files) or archive.testzip() is not None:
            raise ValueError("Verifica del pacchetto non riuscita.")
except Exception as error:
    if created:
        output.unlink(missing_ok=True)
    print("Creazione del pacchetto non riuscita: " + str(error), file=sys.stderr)
    sys.exit(1)

print("Pacchetto R4 Insurance creato e verificato: " + str(output))
print("File inclusi: " + str(len(files)) + ". Storage contiene soltanto i file .gitignore.")
print("Asset compilati e librerie OCR/PDF inclusi." if options.with_build else "Pacchetto sorgenti: eseguire la build prima dell'avvio, oppure usare --with-build.")
PYTHON
