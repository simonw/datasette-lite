"""Plugin dependencies with an optional native extension and no Pyodide wheel."""
import pytest
from playwright.sync_api import expect

from conftest import boot, build_wheel, root
from test_install_from_github import CORS, PLUGIN, PROXY, PYPROJECT, repo_zip, startup_error
from test_manage_plugins import apply, is_first_worker, open_dialog, plugin_names


@pytest.fixture
def page(shared_context):
    page = shared_context.new_page()
    yield page
    page.close()


def aiocsv_index(page, server, upstream=False):
    """Control which wheels PyPI offers, even if aiocsv starts publishing a pure Python one."""
    wheel, = (root / "wheels").glob("aiocsv-*-py3-none-any.whl")
    requests = []
    index = "https://pypi.org/simple/aiocsv/"
    upstream_url = server + "/upstream/" + wheel.name
    files = [{"filename": wheel.name, "url": upstream_url, "hashes": {}}] if upstream else []

    def serve_index(route):
        requests.append("pypi")
        route.fulfill(
            json={"name": "aiocsv", "files": files},
            content_type="application/vnd.pypi.simple.v1+json",
            headers=CORS,
        )

    def serve_upstream(route):
        requests.append("upstream")
        route.fulfill(path=wheel)

    def serve_fallback(route):
        requests.append("fallback")
        route.continue_()

    page.route(index, serve_index)
    page.route(upstream_url, serve_upstream)
    page.route(server + "/wheels/" + wheel.name, serve_fallback)
    return requests


@pytest.mark.parametrize("upstream", [False, True])
def test_plugin_dependency(page, subpath_server, upstream):
    requests = aiocsv_index(page, subpath_server, upstream)
    plugin = repo_zip({
        "pyproject.toml": PYPROJECT.replace('["datasette"]', '["datasette", "aiocsv>=1.3"]'),
        "datasette_lite_test_stream.py": "from aiocsv import AsyncDictReader\n" + PLUGIN,
    })
    page.route(PROXY + "/**", lambda route: route.fulfill(body=plugin, headers=CORS))
    boot(page, subpath_server + "/?memory=1&install=simonw/datasette-lite-test-stream")
    assert plugin_names(page) == ["datasette-lite-test-stream"]
    assert requests == ["pypi", "upstream" if upstream else "fallback"]


def test_incompatible_version(page, static_server):
    requests = aiocsv_index(page, static_server)
    error = startup_error(page, static_server + "/?memory=1&install=aiocsv%3E%3D2")
    expect(error).to_contain_text("Can't find a pure Python 3 wheel for 'aiocsv>=2'")
    assert requests == ["pypi"]


def test_install_plugin_wheel_in_place(page, static_server, generated_fixtures):
    wheel = build_wheel(
        generated_fixtures,
        "datasette-lite-test-stream",
        root / "tests" / "plugins" / "datasette_lite_test_stream.py",
        version="0.3",
        requires=["aiocsv>=1.3"],
    )
    requests = aiocsv_index(page, static_server)
    boot(page, static_server + "/?memory=1")
    assert requests == []
    page.evaluate("window.firstWorker = datasetteWorker")
    dialog = open_dialog(page)
    dialog.locator("input[type=text]").fill(static_server + "/tests/fixtures/generated/" + wheel)
    apply(page, dialog)
    assert requests == ["pypi", "fallback"]
    assert plugin_names(page) == ["datasette-lite-test-stream"]
    assert is_first_worker(page)
