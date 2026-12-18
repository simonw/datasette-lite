# /// script
# dependencies = ["packaging"]
# ///
"""Generate a static Simple Repository API index for the wheels in this directory."""
from collections import defaultdict
from hashlib import sha256
from pathlib import Path
import sys

from packaging.utils import parse_wheel_filename


def write_page(directory, title, links):
    directory.mkdir(exist_ok=True)
    (directory / "index.html").write_text(
        f"<!doctype html>\n<title>{title}</title>\n"
        + "".join(f'<a href="{url}">{label}</a><br>\n' for url, label in links)
    )


def build_index(directory):
    projects = defaultdict(list)
    for wheel in sorted(directory.glob("*.whl")):
        name, _, _, tags = parse_wheel_filename(wheel.name)
        if not all(tag.abi == "none" and tag.platform == "any" for tag in tags):
            raise ValueError(f"Expected a pure Python wheel: {wheel.name}")
        digest = sha256(wheel.read_bytes()).hexdigest()
        projects[name].append((f"../{wheel.name}#sha256={digest}", wheel.name))
    for name, links in projects.items():
        write_page(directory / name, name, links)
    write_page(directory, "Datasette Lite wheels", [(f"{name}/", name) for name in projects])


if __name__ == "__main__":
    build_index(Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).parent)
