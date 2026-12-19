import csv
import json


def checked_rows(reader, headers):
    # Reject inputs where constructing a dict would silently discard fields.
    if not headers or any(not field.strip() for field in headers):
        raise ValueError("Each column needs a name in the first row")
    if len({field.casefold() for field in headers}) != len(headers):
        raise ValueError("Duplicate column names in the first row")
    for row in reader:
        if not row:
            continue
        if len(row) > len(headers):
            raise ValueError(f"More fields than column names on line {reader.line_num}")
        yield dict(zip(headers, row + [None] * (len(headers) - len(row))))


def import_table(
    db, bit, source_type, source_bytes, *, delimiter=None, text_only=False
):
    "Import a file into the table called bit of db, a sqlite_utils.Database"
    from io import BytesIO, TextIOWrapper
    from itertools import islice
    from sqlite_utils.utils import TypeTracker
    if source_type in ("csv", "tsv"):
        fp = BytesIO(source_bytes)
        tracker = TypeTracker()
        if delimiter is not None:
            if delimiter not in (",", ";", "\t"):
                raise ValueError("Expected comma, semicolon or tab")
        elif source_type == "tsv":
            delimiter = "\t"
        else:
            # Auto-detect CSV delimiter (comma vs semicolon)
            sample = b"".join(islice(fp, 5))
            fp.seek(0)
            delimiter = ";" if sample.count(b";") > sample.count(b",") else ","
        text = TextIOWrapper(fp, encoding="utf-8-sig", newline="")
        reader = csv.reader(text, delimiter=delimiter, strict=True)
        headers = next(reader, [])
        rows = checked_rows(reader, headers)
        db[bit].insert_all(rows if text_only else tracker.wrap(rows), alter=True)
        if not db[bit].exists():
            # A file with just a header still gets an empty table
            db[bit].create({column: str for column in headers} or {"value": str})
        elif tracker.types:
            db[bit].transform(types=tracker.types)
    elif source_type == "json":
        pk = None
        json_bytes = source_bytes
        try:
            json_data = json.loads(json_bytes)
        except json.decoder.JSONDecodeError:
            # Maybe it's newline-delimited JSON?
            # This will raise an unhandled exception if not
            json_data = [json.loads(line) for line in json_bytes.splitlines() if line.strip()]
        if isinstance(json_data, dict) and all(isinstance(v, dict) for v in json_data.values()):
            fixed = []
            pk = "_key"
            for key, value in json_data.items():
                if "_key" in value:
                    raise ValueError("Cannot store object keys because the data already has a _key field")
                value["_key"] = key
                fixed.append(value)
            json_data = fixed
        elif isinstance(json_data, dict):
            object_lists = [
                value for value in json_data.values()
                if (
                    isinstance(value, list)
                    and value
                    and all(isinstance(item, dict) for item in value)
                )
            ]
            if object_lists:
                json_data = max(object_lists, key=len)
        if not isinstance(json_data, list) or not all(isinstance(row, dict) for row in json_data):
            raise ValueError("JSON data must be a list of objects")
        db[bit].insert_all(json_data, pk=pk, alter=True)
    else:
        raise ValueError(f"Unsupported table format: {source_type}")


async def refresh_catalog(ds):
    """Datasette 1.0 lists databases and tables from a catalog that it brings
    up to date at most once a second: do it now, so that the page shown next
    has what was just loaded."""
    import inspect
    refresh = getattr(ds, "refresh_schemas", None)
    if refresh is None:
        return
    if "force" in inspect.signature(refresh).parameters:
        await refresh(force=True)
    else:
        await refresh()
