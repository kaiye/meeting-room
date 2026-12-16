"""Copy a closed meeting library and rebase the absolute audio references."""
from pathlib import Path
import sqlite3
import shutil
import sys
import tempfile
from contextlib import closing


def move_copy(source, dest):
    source = source.resolve(strict=True)
    dest = dest.resolve()
    if dest.is_relative_to(source) or dest.exists():
        raise ValueError("Choose a new folder outside the existing library")
    stage = Path(tempfile.mkdtemp(dir=dest.parent))
    try:
        for name in ("meetings", "speakers"):
            folder = source / name
            if folder.exists():
                shutil.copytree(folder, stage / name)
        db = "meetingroom.db"
        with closing(sqlite3.connect((source / db).as_uri() + "?mode=ro", uri=True)) as src, \
                closing(sqlite3.connect(stage / db)) as dst:
            src.backup(dst)
            for table in ("meetings", "speaker_clips"):
                dst.execute(f"""UPDATE {table} SET audio_path = ?2 || substr(audio_path,length(?1)+1)
                             WHERE substr(audio_path,1,length(?1)) = ?1""",
                            (str(source) + "\\", str(dest) + "\\"))
            dst.commit()
            if dst.execute("pragma quick_check").fetchone() != ("ok",):
                raise ValueError("Database integrity check failed")
        stage.rename(dest)
    finally:
        if stage.exists():
            shutil.rmtree(stage)


if __name__ == "__main__":
    move_copy(Path(sys.argv[1]), Path(sys.argv[2]))
