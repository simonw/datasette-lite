# /// script
# requires-python = ">=3.14"
# dependencies = ["setuptools==84.2.1"]
# ///
"""Rebuild with uv run wheels/build-aiocsv.py [path/to/aiocsv-1.4.2.tar.gz]."""

from contextlib import chdir
import hashlib
import io
import os
from pathlib import Path
import sys
import tarfile
import tempfile
from urllib.request import urlopen

from setuptools.build_meta import build_wheel

URL = "https://files.pythonhosted.org/packages/7f/7d/b7303286fe2957cc3de0d76b263de42a96736841cf12c4380e670c6552e9/aiocsv-1.4.2.tar.gz"
SHA256 = "74ad4bb7d7398e1ff4f90642f41d1a4da3d2e8b795ca4451390cabead1f315a4"

output = Path(__file__).resolve().parent
if len(sys.argv) > 1:
    source = Path(sys.argv[1]).read_bytes()
else:
    with urlopen(URL, timeout=30) as response:
        source = response.read()
if hashlib.sha256(source).hexdigest() != SHA256:
    sys.exit("Unexpected SHA-256 for aiocsv source archive")

os.environ["SOURCE_DATE_EPOCH"] = "1793347440"  # PyPI upload time
os.umask(0o022)
with tempfile.TemporaryDirectory() as tmp:
    with tarfile.open(fileobj=io.BytesIO(source)) as archive:
        archive.extractall(tmp, filter="data")
    with chdir(Path(tmp) / "aiocsv-1.4.2"):
        # setup.py only declares the C extension. Without it aiocsv uses parser.py.
        for name in ("setup.py", "aiocsv/_parser.c", "aiocsv/_parser.pyi"):
            Path(name).unlink()
        wheel = output / build_wheel(str(output))
print(hashlib.sha256(wheel.read_bytes()).hexdigest(), wheel.name)
