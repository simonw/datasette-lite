"""Load data from a GitHub repository with the Contents API and raw files mocked."""
from urllib.parse import urlsplit

import pytest
from playwright.sync_api import expect

from conftest import boot, database_names
from test_load_buttons import click_load
from test_url_patterns import iframe_base, table_json

REPO = "owner/repo"
API = "https://api.github.com/repos/" + REPO + "/"
RAW = "https://raw.githubusercontent.com/" + REPO + "/trunk/"
CORS = {"access-control-allow-origin": "*"}


def entry(path, kind="file"):
    return {
        "type": kind,
        "name": path.split("/")[-1],
        "path": path,
        "url": API + "contents/" + path + "?ref=trunk",
        "download_url": RAW + path if kind == "file" else None,
    }


def test_repo_imports_nested_files(page, static_server):
    files = {
        "items.csv": "id,name\n1,First\n",
        "nested/items.csv": "id,name\n2,Second\n",
        "nested/places.TSV": "city\tpopulation\nParis, France\t2100000\n",
        "nested/rows.json": '[{"name": "Third"}]',
        "nested/config.json": '{"title": "Example"}',
        "nested/tags.json": '["one", "two"]',
        "nested/empty.csv": "id,name\n",
        "nested/none.json": "[]",
    }
    listings = {
        "": [entry("nested", "dir"), entry("items.csv"), entry("ignore.sql")],
        "nested": [entry(path) for path in files if path.startswith("nested/")],
    }
    listed = []
    downloaded = []

    def contents(route):
        path = urlsplit(route.request.url).path.split("/contents")[1].strip("/")
        listed.append(path)
        route.fulfill(json=listings[path], headers=CORS)

    def raw(route):
        path = route.request.url[len(RAW):]
        downloaded.append(path)
        route.fulfill(body=files.get(path, ""), headers=CORS)

    page.context.route(API + "**", contents)
    page.context.route(RAW + "**", raw)
    boot(page, static_server + "/?repo=" + REPO + "&csv=tests/fixtures/items.csv")
    assert listed == ["", "nested"]
    assert sorted(downloaded) == sorted(files)
    assert database_names(page) == ["data"]
    base = iframe_base(page)

    def row(table):
        return table_json(page, base + "/data/" + table + ".json?_shape=array")[0]

    assert row("items")["name"] == "First"
    assert row("items_1")["name"] == "Second"
    assert row("items_2")["name"] == "Widget"
    assert row("places") == {"rowid": 1, "city": "Paris, France", "population": 2100000}
    assert row("rows")["name"] == "Third"
    assert row("config")["title"] == "Example"
    assert row("tags")["value"] == "one"
    for table in ("empty", "none"):
        assert table_json(page, base + "/data/" + table + ".json?_shape=array") == []

    # Adding a file to the running instance keeps the repo's table names.
    page.evaluate("window.notReloaded = true")
    click_load(page, "json-url", static_server + "/tests/fixtures/rows.json", "^/data/rows_1$")
    assert row("rows_1")["name"] == "Item 1"


def test_repo_url_downloads_in_parallel(page, static_server):
    page.context.route(
        API + "**",
        lambda route: route.fulfill(json=[entry("one.csv"), entry("two.json")], headers=CORS),
    )
    # Neither file nor Pyodide responds. Both downloads should start anyway.
    page.context.route("**/pyodide.mjs", lambda route: None)
    page.context.route(RAW + "**", lambda route: None)
    with page.expect_request(RAW + "one.csv"), page.expect_request(RAW + "two.json"):
        page.goto(static_server + "/?repo=https://github.com/" + REPO)


@pytest.mark.parametrize("limit", ["directory", "quota"])
def test_repo_uses_recursive_tree(page, static_server, limit):
    # A full page can be missing files. A directory can itself contain
    # subdirectories, so keep the last API request for the recursive tree.
    headers = dict(CORS)
    if limit == "directory":
        entries = [entry(f"{i}.txt") for i in range(1000)]
    else:
        entries = [entry("more", "dir")]
        headers.update({
            "access-control-expose-headers": "X-RateLimit-Remaining",
            "x-ratelimit-remaining": "1",
        })
    page.context.route(
        API + "contents",
        lambda route: route.fulfill(json=entries, headers=headers),
    )
    page.context.route(
        API + "git/trees/HEAD?recursive=1",
        lambda route: route.fulfill(
            json={"tree": [{"path": "more/my data.csv", "type": "blob"}], "truncated": False},
            headers=CORS,
        ),
    )
    raw = "https://raw.githubusercontent.com/" + REPO + "/HEAD/more/my%20data.csv"
    page.context.route("**/pyodide.mjs", lambda route: None)
    page.context.route(raw, lambda route: None)
    with page.expect_request(raw):
        page.goto(static_server + "/?repo=" + REPO)


@pytest.mark.parametrize("repo,status,error", [
    ("not-a-repo", 200, "?repo="),
    (REPO, 404, "HTTP 404"),
    (REPO, 200, "No CSV, TSV or JSON files"),
])
def test_repo_error(page, static_server, repo, status, error):
    page.context.route(
        API + "**", lambda route: route.fulfill(status=status, json=[], headers=CORS)
    )
    page.goto(static_server + "/?repo=" + repo)
    expect(page.locator("#output")).to_contain_text(error, timeout=30_000)


def test_repo_import_error_names_the_file(page, static_server):
    page.context.route(
        API + "contents",
        lambda route: route.fulfill(json=[entry("bad.json")], headers=CORS),
    )
    page.context.route(RAW + "bad.json", lambda route: route.fulfill(body="{", headers=CORS))
    page.goto(static_server + "/?repo=" + REPO)
    expect(page.locator("#output .error p")).to_contain_text(RAW + "bad.json", timeout=180_000)
