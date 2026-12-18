"""?export=1 adds a database action to download a SQLite snapshot."""
from contextlib import closing
import re
import sqlite3

import pytest
from playwright.sync_api import expect

from conftest import app_path, boot, datasette_frame


@pytest.fixture
def page(shared_context):
    page = shared_context.new_page()
    yield page
    page.close()


def download_database(page, frame):
    frame.locator(".actions-menu-links summary").click()
    with page.expect_download() as download_info:
        frame.locator(".actions-menu-links a", has_text="Export this database").click()
    return download_info.value


def export_status(page, database):
    return datasette_frame(page).evaluate(
        "async name => (await fetch(name + '/-/lite-export-database')).status", database
    )


@pytest.mark.parametrize("ref", ["", "&ref=stable"])
def test_export_database(page, static_server, ref):
    # A database created in the browser, with no ?root= or ?install= required
    frame = boot(page, static_server + "/?export=1&csv=tests/fixtures/items.csv" + ref + "#/data")
    download = download_database(page, frame)
    assert re.fullmatch(r"data-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}\.db", download.suggested_filename)
    with closing(sqlite3.connect(download.path())) as db:
        assert db.execute("pragma integrity_check").fetchone() == ("ok",)
        assert db.execute("select name, qty from items order by id").fetchall() == [
            ("Widget", 5),
            ("Gadget", 12),
            ("Sprocket", 7),
        ]
    assert app_path(page) == "/data"
    assert export_status(page, "_internal") == 404


def test_export_after_edit(page, static_server):
    frame = boot(page, static_server + "/?export=1&root=1&url=tests/fixtures/generated/demo.db#/demo")
    status = datasette_frame(page).evaluate(
        """async () => {
            const response = await fetch("demo/dogs/-/insert", {
                method: "POST",
                headers: {"content-type": "application/json"},
                body: JSON.stringify({row: {name: "Rover", age: 4}}),
            });
            return response.status;
        }"""
    )
    assert status == 201
    download = download_database(page, frame)
    assert download.suggested_filename.startswith("demo-")
    assert download.suggested_filename.endswith(".db")
    with closing(sqlite3.connect(download.path())) as db:
        assert db.execute("select name from dogs order by id").fetchall() == [
            ("Cleo",), ("Pancakes",), ("Rover",),
        ]


@pytest.mark.parametrize(
    "options, database",
    [
        ("url=tests/fixtures/generated/demo.db", "demo"),
        ("export=0&url=tests/fixtures/generated/demo.db", "demo"),
        ("export=1&memory=1", "_memory"),
        ("export=1&url=tests/fixtures/generated/demo.db&s.default_allow_download=false", "demo"),
        ("export=1&url=tests/fixtures/generated/demo.db&s.permissions.view-database-download=false", "demo"),
    ],
)
def test_export_unavailable(page, static_server, options, database):
    frame = boot(page, f"{static_server}/?{options}#/{database}")
    expect(frame.locator("h1")).to_have_text(database)
    expect(frame.get_by_text("Export this database")).to_have_count(0)
    # A direct request should not download anything either
    assert export_status(page, database) == 404
