# The offline package runs these definitions after the ASGI bridge and imports.py
# in a single Pyodide interpreter. All sources are local files at startup.
from contextlib import closing
import re
import tempfile
import csv
import json
import os
import sqlite3
import sys

# https://github.com/pyodide/pyodide/issues/3880#issuecomment-1560130092
os.link = os.symlink
# Recent platformdirs releases (imported by Datasette's vendored pint) call
# os.geteuid(), which Pyodide does not provide
if not hasattr(os, "geteuid"):
    os.geteuid = os.getuid

# Pyodide is built without OpenSSL, so hashlib lacks the functions OpenSSL
# provides. datasette-auth-passwords (and anything else that hashes passwords
# the standard way) needs pbkdf2_hmac: this is the pure Python implementation
# CPython itself shipped as a fallback until Python 3.12.
import hashlib  # noqa: E402
if not hasattr(hashlib, "pbkdf2_hmac"):
    _trans_5C = bytes((x ^ 0x5C) for x in range(256))
    _trans_36 = bytes((x ^ 0x36) for x in range(256))

    def _pbkdf2_hmac(hash_name, password, salt, iterations, dklen=None):
        if not isinstance(hash_name, str):
            raise TypeError(hash_name)
        if not isinstance(password, (bytes, bytearray)):
            password = bytes(memoryview(password))
        if not isinstance(salt, (bytes, bytearray)):
            salt = bytes(memoryview(salt))
        inner = hashlib.new(hash_name)
        outer = hashlib.new(hash_name)
        blocksize = getattr(inner, "block_size", 64)
        if len(password) > blocksize:
            password = hashlib.new(hash_name, password).digest()
        password = password + b"\x00" * (blocksize - len(password))
        inner.update(password.translate(_trans_36))
        outer.update(password.translate(_trans_5C))

        def prf(msg, inner=inner, outer=outer):
            icpy = inner.copy()
            ocpy = outer.copy()
            icpy.update(msg)
            ocpy.update(icpy.digest())
            return ocpy.digest()

        if iterations < 1:
            raise ValueError(iterations)
        if dklen is None:
            dklen = outer.digest_size
        if dklen < 1:
            raise ValueError(dklen)
        dkey = b""
        loop = 1
        while len(dkey) < dklen:
            prev = prf(salt + loop.to_bytes(4, "big"))
            rkey = int.from_bytes(prev, "big")
            for _ in range(iterations - 1):
                prev = prf(prev)
                rkey ^= int.from_bytes(prev, "big")
            loop += 1
            dkey += rkey.to_bytes(inner.digest_size, "big")
        return dkey[:dklen]

    hashlib.pbkdf2_hmac = _pbkdf2_hmac

# Increase CSV field size limit to the maximum possible
# https://stackoverflow.com/a/15063941
_field_size_limit = sys.maxsize
while True:
    try:
        csv.field_size_limit(_field_size_limit)
        break
    except OverflowError:
        _field_size_limit = int(_field_size_limit / 10)

ds = None
bridge = None
_base_url = "/"


def _read(path):
    with open(path, "rb") as fp:
        return fp.read()


def _db_name(name):
    if not name or name in (".", "..", "_internal", "_memory") or re.search(r"[/?%#\\\x00]", name):
        raise ValueError("Choose a database name without path or URL characters")
    return name


def _connect(path):
    conn = sqlite3.connect(path)
    conn.execute("PRAGMA trusted_schema = OFF")
    return conn


def _validate_database(path):
    with open(path, "rb") as fp:
        if fp.read(16) != b"SQLite format 3\0":
            raise ValueError("Expected a standalone SQLite database")
    with closing(_connect(path)) as conn:
        if conn.execute("PRAGMA quick_check(1)").fetchone()[0] != "ok":
            raise ValueError("SQLite could not verify this database")


def _import(item):
    """Stage the new table separately so a parse error cannot leave partial rows."""
    import sqlite_utils

    db_path = _db_name(item["database"]) + ".db"
    content = _read(item["path"])
    with closing(_connect(db_path)) as conn:
        used = {r[0].casefold() for r in conn.execute("select name from sqlite_master")}
        table = item["table"] or "table"
        suffix = 1
        while table.casefold() in used:
            table = f'{item["table"]}_{suffix}'
            suffix += 1
        # sqlite-utils can commit several batches. Only the final copy is
        # performed against the workspace database, in a single transaction.
        with tempfile.TemporaryDirectory() as directory:
            staged = os.path.join(directory, "staged.db")
            db = sqlite_utils.Database(staged)
            try:
                import_table(db, table, item["type"], content,
                             text_only=item.get("text_only"), delimiter=item.get("delimiter"))
                schema = db[table].schema
                if not schema:
                    raise ValueError("No rows or columns to import")
            finally:
                db.conn.close()
            name = _quote(table)
            conn.execute("ATTACH DATABASE ? AS staged", [staged])
            with conn:
                conn.execute("BEGIN IMMEDIATE")
                conn.execute(schema)
                conn.execute(f"INSERT INTO main.{name} SELECT * FROM staged.{name}")
    return table


async def start(settings_json, log):
    global ds, bridge, _base_url
    settings = json.loads(settings_json)
    _base_url = settings["base_url"]
    names = []
    for item in settings["databases"]:
        name = _db_name(item["name"]) + ".db"
        _validate_database(item["path"])
        os.replace(item["path"], name)
        names.append(name)
    for item in settings["imports"]:
        db_file = _db_name(item["database"]) + ".db"
        _import(item)
        os.remove(item["path"])
        if db_file not in names:
            names.append(db_file)

    log("Starting Datasette...")
    from datasette.app import DEFAULT_SETTINGS, Datasette

    ds_settings = {"base_url": _base_url, "num_sql_threads": 0}
    # Datasette 0.x does not recognize this setting.
    if "allow_signed_tokens" in DEFAULT_SETTINGS:
        ds_settings["allow_signed_tokens"] = False
    kwargs = {}
    config = {}
    if settings.get("stylesheet"):
        config["extra_css_urls"] = [settings["stylesheet"]]
    if settings.get("land_url"):
        # The optional MapLibre wheel would otherwise request OpenFreeMap
        # tiles, fonts and styles as soon as a table has coordinates.
        config["plugins"] = {
            "datasette-maplibre": {
                "style": {
                    "version": 8,
                    "sources": {
                        "land": {"type": "geojson", "data": settings["land_url"], "attribution": "Natural Earth"}
                    },
                    "layers": [
                        {"id": "water", "type": "background", "paint": {"background-color": "#c9e5f5"}},
                        {"id": "land", "type": "fill", "source": "land", "paint": {"fill-color": "#f2f1e6"}},
                    ],
                }
            }
        }
    if config:
        # Datasette 0.x reads extra_css_urls from metadata, 1.x from config.
        import inspect
        key = "config" if "config" in inspect.signature(Datasette.__init__).parameters else "metadata"
        kwargs[key] = config
    ds = Datasette(names, settings=ds_settings, memory=settings["memory"], **kwargs)
    # Apply to connections opened by Datasette and its plugins as well as
    # to the temporary connections used for import and export.
    prepare_connection = ds._prepare_connection
    def prepare(conn, *args, **kwargs):
        conn.execute("PRAGMA trusted_schema = OFF")
        return prepare_connection(conn, *args, **kwargs)
    ds._prepare_connection = prepare
    await ds.invoke_startup()
    app = ds.app()
    if _base_url != "/":
        app = datasette_base_url_fixes(app, _base_url)
    if settings.get("land_url"):
        app = restrict_popup_images(app)
    bridge = ASGIBridge(app)
    await bridge.startup()
    database_changes()  # Establish data_version baselines after startup.


def restrict_popup_images(app):
    # The map plugin can display an image URL supplied by a row's popup.
    async def wrapped(scope, receive, send):
        async def with_policy(message):
            if message["type"] == "http.response.start":
                message.setdefault("headers", []).append(
                    (b"content-security-policy", b"img-src 'self' data: blob:")
                )
            await send(message)

        await app(scope, receive, with_policy)

    return wrapped


async def add(item_json):
    from datasette.database import Database

    item = json.loads(item_json)
    if item["type"] == "database":
        _validate_database(item["path"])
        database = base = _db_name(item["name"])
        suffix = 2
        while database.casefold() in {name.casefold() for name in ds.databases}:
            database = f"{base}_{suffix}"
            suffix += 1
        os.replace(item["path"], database + ".db")
        table = None
    else:
        database = _db_name(item["database"])
        table = _import(item)
    if database not in ds.databases:
        ds.add_database(Database(ds, path=database + ".db", is_mutable=True), name=database)
    await refresh_catalog(ds)
    return json.dumps({"database": database, "table": table})


# A dedicated read connection sees PRAGMA data_version change only on commits
# by *other* connections, including plugin and import writes. Compare on the
# same connection each time. Keep the revision separate from SQLite's value.
_watchers = {}
_versions = {}
_revisions = {}


def database_changes():
    changes = []
    for name, db in ds.databases.items():
        if not db.path or name == "_internal":
            continue
        if name not in _watchers:
            _watchers[name] = _connect(db.path)
        version = _watchers[name].execute("PRAGMA data_version").fetchone()[0]
        if version != _versions.get(name):
            _versions[name] = version
            _revisions[name] = _revisions.get(name, 0) + 1
            changes.append({"database": name, "revision": _revisions[name]})
    return json.dumps(changes)


def _quote(name):
    return '"' + name.replace('"', '""') + '"'


def snapshot(name):
    db = ds.get_database(name)
    if name == "_internal":
        raise ValueError("Select a user database")
    with tempfile.NamedTemporaryFile(delete=False, suffix=".db") as fp:
        path = fp.name
    try:
        with closing(db.connect()) as source, closing(_connect(path)) as target:
            source.backup(target)
            if target.execute("PRAGMA integrity_check(1)").fetchone()[0] != "ok":
                raise ValueError("The exported database failed its integrity check")
        return path
    except Exception:
        os.unlink(path)
        raise
