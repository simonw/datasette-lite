# Offline coastline from world-atlas 2.0.2 (Natural Earth, public domain).
# Run by build.mjs in Pyodide with the pinned datasette-charts wheel.
import json
from pathlib import Path
from zipfile import ZipFile

vendor = "datasette_charts/static/vendor/"
with ZipFile(charts_wheel) as wheel:
    topology = json.loads(wheel.read(vendor + "land-110m.json"))
    Path("/bundle/land-license.txt").write_bytes(wheel.read(vendor + "README.md"))

sx, sy = topology["transform"]["scale"]
tx, ty = topology["transform"]["translate"]


def ring(index):
    # TopoJSON stores each arc as integer deltas.
    points = []
    x = y = 0
    for dx, dy in topology["arcs"][index]:
        x += dx
        y += dy
        points.append((round(x * sx + tx, 4), round(y * sy + ty, 4)))
    # world-atlas represents both ends of the antimeridian as -180.
    # Put each endpoint on the same side as its adjacent coast.
    for end, neighbor in [(0, 1), (-1, -2)]:
        if points[end][0] == -180 and points[neighbor][0] > 0:
            points[end] = (180, points[end][1])
    if points[0][0] == -180 and points[-1][0] == 180:
        # Antarctica closes around the South Pole.
        points.extend([(180, -90), (0, -90), (-180, -90)])
    if points[-1] != points[0]:
        points.append(points[0])
    return points[::-1]  # GeoJSON winding is opposite to world-atlas.


(land,) = topology["objects"]["land"]["geometries"]
polygons = []
for outer, *holes in land["arcs"]:
    # In this dataset the only joined arcs meet at ±180 (Fiji and Russia).
    # Keep them separate in GeoJSON. The sole hole, the Caspian Sea, is
    # inside the final arc of the Eurasian polygon.
    polygons.extend([ring(index)] for index in outer)
    polygons[-1].extend(ring(index) for hole in holes for index in hole)

feature = {
    "type": "Feature",
    "properties": {},
    "geometry": {"type": "MultiPolygon", "coordinates": polygons},
}
Path("/bundle/land.geojson").write_text(json.dumps(feature, separators=(",", ":")))
