"""?pk=table.column and ?fk=table.column:other_table give the tables imported
from CSV, JSON and Parquet files primary and foreign keys, and ?fk=auto guesses
them from column names - so that Datasette shows foreign key values as labelled
links and detects many-to-many relationships through junction tables.
?label=table.column picks the column those labels come from."""
import re
from urllib.parse import quote

import pytest
from playwright.sync_api import Page, expect

from conftest import BOOT_TIMEOUT, boot, datasette_frame

F = "tests/fixtures/"
# movies(id, title, year, director_id), people(id, full_name, born),
# genres(id, name),
# movie_actors(movie_id, person_id, role), movie_genres(movie_id, genre_id)
MOVIES = "&".join(
    "csv=" + F + name + ".csv"
    for name in ("movies", "people", "genres", "movie_actors", "movie_genres")
)


@pytest.fixture
def page(shared_context):
    page = shared_context.new_page()
    yield page
    page.close()


def api(page: Page, path):
    "GET a JSON API path from inside the Datasette iframe"
    return datasette_frame(page).evaluate(
        """async path => {
            const base = location.pathname.match(/^.*?\\/app\\/[^/]+/)[0];
            return (await fetch(base + path)).json();
        }""",
        path,
    )


def query(page: Page, sql, **params):
    path = "/data/-/query.json?_shape=array&sql=" + quote(sql)
    for key, value in params.items():
        path += "&{}={}".format(key, quote(value))
    return api(page, path)


def schema(page: Page, table):
    "The CREATE TABLE statement of a table in the data database"
    rows = query(page, "select sql from sqlite_master where name = :name", name=table)
    # Identifiers are quoted differently by different sqlite-utils versions
    return re.sub(r'["\[\]]', "", rows[0]["sql"])


def index_columns(page: Page, table):
    "The first column of every index on a table"
    rows = query(
        page,
        "select name from sqlite_master where type = 'index' and tbl_name = :name",
        name=table,
    )
    columns = set()
    for row in rows:
        info = query(page, "select name from pragma_index_info(:name) where seqno = 0", name=row["name"])
        columns.update(item["name"] for item in info)
    return columns


def test_pk_and_fk_parameters(page, static_server):
    frame = boot(
        page,
        static_server + "/?" + MOVIES
        + "&pk=movies.id&pk=people.id&pk=movie_actors.movie_id,person_id"
        + "&fk=movie_actors.movie_id:movies&fk=movie_actors.person_id:people.id"
        + "&fk=movies.director_id:people&label=people.full_name#/data/movies",
        wait_for="td.col-director_id",
    )
    # A plain foreign key: the director column shows labelled links, using
    # the ?label= column - people has no column Datasette would guess
    expect(frame.locator("td.col-director_id a").first).to_have_text("Ridley Scott")
    assert "id INTEGER PRIMARY KEY" in schema(page, "movies")
    actors = schema(page, "movie_actors")
    assert re.search(r"PRIMARY KEY\s*\(movie_id,\s*person_id\)", actors), actors
    assert "REFERENCES movies(id)" in actors
    assert "REFERENCES people(id)" in actors
    # The junction table is detected: movies has a many-to-many to people
    m2m = api(page, "/data/movies.json?_extra=m2m")["m2m"]
    assert set(m2m) == {"movie_actors"}
    assert m2m["movie_actors"]["table"] == "people"
    assert m2m["movie_actors"]["junction_kind"] == "extra_columns"
    aliens = m2m["movie_actors"]["rows"]["2"]
    assert aliens["total"] == 2
    roles = {item["label"]: item["links"][0]["through"]["role"] for item in aliens["items"]}
    assert roles == {"Sigourney Weaver": "Ripley", "Michael Biehn": "Hicks"}
    # Foreign key columns are indexed, for the other direction
    assert "person_id" in index_columns(page, "movie_actors")


def test_fk_auto(page, static_server):
    boot(page, static_server + "/?fk=auto&" + MOVIES + "#/data/movies", wait_for="td.col-title")
    genres = schema(page, "movie_genres")
    assert "REFERENCES movies(id)" in genres
    assert "REFERENCES genres(id)" in genres
    # Two guessed foreign keys with unique pairs become the primary key
    assert re.search(r"PRIMARY KEY\s*\(movie_id,\s*genre_id\)", genres), genres
    assert "id INTEGER PRIMARY KEY" in schema(page, "genres")
    assert "id INTEGER PRIMARY KEY" in schema(page, "movies")
    # person_id -> people is an irregular plural, which auto does not guess,
    # and nothing is called directors
    actors = schema(page, "movie_actors")
    assert "REFERENCES movies(id)" in actors
    assert "REFERENCES people" not in actors
    assert "PRIMARY KEY" not in actors
    assert "REFERENCES" not in schema(page, "movies")
    m2m = api(page, "/data/movies.json?_extra=m2m")["m2m"]
    assert set(m2m) == {"movie_genres"}
    assert m2m["movie_genres"]["junction_kind"] == "plain"


def test_fk_auto_with_explicit_parameters(page, static_server):
    boot(
        page,
        static_server + "/?fk=auto&pk=people.id&fk=movie_actors.person_id:people&"
        + MOVIES + "#/data/people/1",
    )
    m2m = api(page, "/data/movies.json?_extra=m2m")["m2m"]
    assert set(m2m) == {"movie_actors", "movie_genres"}
    assert set(api(page, "/data/people.json?_extra=m2m")["m2m"]) == {"movie_actors"}
    # And the relationship filter works: the cast of Aliens
    cast = api(page, "/data/people.json?_shape=array&_m2m.movie_actors=2")
    assert sorted(person["full_name"] for person in cast) == ["Michael Biehn", "Sigourney Weaver"]


def test_without_label_parameter_links_show_the_key(page, static_server):
    frame = boot(
        page,
        static_server + "/?" + MOVIES + "&pk=people.id&fk=movies.director_id:people#/data/movies",
        wait_for="td.col-director_id",
    )
    expect(frame.locator("td.col-director_id a").first).to_have_text("3")


@pytest.mark.parametrize(
    "params,message",
    (
        (
            "fk=movie_actors.person_id:people",
            "?fk=movie_actors.person_id:people: people has no single-column primary key"
            " - add ?pk=people.column",
        ),
        ("pk=movies", "?pk=movies: expected table.column or table.column1,column2"),
        ("fk=auto&fk=movies.id:nowhere", "?fk=movies.id:nowhere: no table called nowhere"),
        ("label=people.nope", "?label=people.nope: people has no column called nope"),
        ("label=people", "?label=people: expected table.column"),
    ),
)
def test_bad_parameter_stops_startup(page, static_server, params, message):
    page.goto(static_server + "/?" + MOVIES + "&" + params)
    page.wait_for_function(
        "document.getElementById('output').textContent.length", timeout=BOOT_TIMEOUT
    )
    assert message in page.locator("#output").text_content()

