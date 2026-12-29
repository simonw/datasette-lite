"""Open databases on dbshare.town by at:// URI, with the atproto servers mocked."""
from urllib.parse import parse_qs, urlsplit

import pytest
from playwright.sync_api import expect

from conftest import boot, database_names
from test_load_buttons import click_load
from test_url_patterns import iframe_base, table_json

DID = "did:plc:abc123"
RKEY = "3n5r4bu5j6x2o"
URI = "at://" + DID + "/town.dbshare.database/" + RKEY
PDS = "https://pds.example.com"
CORS = {"access-control-allow-origin": "*"}


class Atproto:
    "The servers involved. Upload a new version by changing cid and file."

    def __init__(self, context, generated):
        self.generated = generated
        self.cid = "cid-1"
        self.file = "demo.db"
        self.format = "sqlite"
        self.requests = []
        context.route("https://public.api.bsky.app/**", self.resolve_handle)
        context.route("https://plc.directory/**", self.did_document)
        context.route("https://web.example.com/**", self.did_document)
        context.route(PDS + "/**", self.pds)

    def resolve_handle(self, route):
        assert route.request.url.endswith("resolveHandle?handle=alice.example.com")
        route.fulfill(json={"did": DID}, headers=CORS)

    def did_document(self, route):
        self.requests.append(route.request.url)
        route.fulfill(
            json={
                "service": [
                    {"id": "#other", "type": "Other", "serviceEndpoint": "https://other.example.com"},
                    {
                        "id": "#atproto_pds",
                        "type": "AtprotoPersonalDataServer",
                        "serviceEndpoint": PDS,
                    },
                ]
            },
            headers=CORS,
        )

    def pds(self, route):
        url = urlsplit(route.request.url)
        params = {key: values[0] for key, values in parse_qs(url.query).items()}
        method = url.path.split("/")[-1]
        self.requests.append((method, params))
        if method == "com.atproto.repo.getRecord":
            if params["rkey"] == "missing":
                route.fulfill(
                    status=400,
                    json={"error": "RecordNotFound", "message": "Could not locate record"},
                    headers=CORS,
                )
                return
            route.fulfill(
                json={
                    "value": {
                        "name": "Dogs",
                        "content": {
                            "$type": "town.dbshare.database#blobContent",
                            "file": {"$type": "blob", "ref": {"$link": self.cid}},
                            "format": self.format,
                        },
                    }
                },
                headers=CORS,
            )
        elif params["cid"] == self.cid:
            route.fulfill(body=(self.generated / self.file).read_bytes(), headers=CORS)
        else:
            route.fulfill(status=400, json={"error": "BlobNotFound"}, headers=CORS)


@pytest.fixture
def atproto(page, generated_fixtures):
    return Atproto(page.context, generated_fixtures)


def dog_names(page):
    path = "{}/{}/dogs.json?_shape=array".format(iframe_base(page), RKEY)
    return [row["name"] for row in table_json(page, path)]


def test_at_uri_opens_the_current_version(page, static_server, atproto):
    url = static_server + "/?url=" + URI
    boot(page, url)
    # Not "town", from the text before the .db in town.dbshare.database
    assert database_names(page) == [RKEY]
    assert dog_names(page) == ["Cleo", "Pancakes"]
    assert atproto.requests == [
        "https://plc.directory/" + DID,
        (
            "com.atproto.repo.getRecord",
            {"repo": DID, "collection": "town.dbshare.database", "rkey": RKEY},
        ),
        ("com.atproto.sync.getBlob", {"did": DID, "cid": "cid-1"}),
    ]
    # A new version is uploaded, and the old file is gone
    atproto.cid = "cid-2"
    atproto.file = "other.db"
    page.goto("about:blank")
    boot(page, url)
    assert dog_names(page) == ["Azi"]


@pytest.mark.parametrize("authority,did", [
    ("alice.example.com", DID),
    ("did:web:web.example.com", "did:web:web.example.com"),
])
def test_other_authorities(page, static_server, atproto, authority, did):
    page.context.route("**/pyodide.mjs", lambda route: None)
    with page.expect_request(PDS + "/xrpc/com.atproto.sync.getBlob?**") as request:
        page.goto(static_server + "/?url=" + URI.replace(DID, authority))
    assert parse_qs(urlsplit(request.value.url).query)["did"] == [did]


def test_load_button(page, static_server, atproto):
    boot(page, static_server + "/?memory=1")
    page.evaluate("window.notReloaded = true")
    click_load(page, "db-url", URI, "^/" + RKEY + "$")
    assert database_names(page) == ["_memory", RKEY]
    assert dog_names(page) == ["Cleo", "Pancakes"]


@pytest.mark.parametrize("uri,format,error", [
    ("at://" + DID + "/app.bsky.feed.post/" + RKEY, "sqlite", "is not a dbshare.town database"),
    (URI.replace(RKEY, "missing"), "sqlite", "Could not locate record"),
    (URI, "parquet", "its format is parquet"),
])
def test_errors(page, static_server, atproto, uri, format, error):
    atproto.format = format
    page.goto(static_server + "/?url=" + uri)
    expect(page.locator("#output")).to_contain_text(error, timeout=180_000)
