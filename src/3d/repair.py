"""Remove exact degenerates and uniquely identifiable small fins, without welding."""

from collections import defaultdict
from math import hypot

import bmesh


SAMPLE_LIMIT = 24


def _triangle_area(a, b, c):
    x, y, z = (b[i] - a[i] for i in range(3))
    u, v, w = (c[i] - a[i] for i in range(3))
    return hypot(y*w - z*v, z*u - x*w, x*v - y*u) / 2


def _edge(a, b):
    return (a, b) if a < b else (b, a)


def _fin(edge, uses, incidences, faces):
    # Treat opposite-wound coincident copies of a fin as one geometric flap.
    groups = defaultdict(set)
    for face, _ in uses:
        groups[faces[face][0]].add(face)
    free = [group for group in groups.values() if all(
        neighbor in group
        for face in group for other in faces[face][1] if other != edge
        for neighbor, _ in incidences[other]
    )]
    if len(free) != 1:
        return None, 'no unique fin with two unattached sides'
    group = free[0]
    support = [(face, forward) for face, forward in uses if face not in group]
    if len(support) != 2 or support[0][1] == support[1][1]:
        return None, 'removal would not leave two oppositely wound faces'
    area = faces[next(iter(group))][2]
    if area >= min(faces[face][2] for face, _ in support):
        return None, 'fin is not smaller than both supporting faces'
    return group, None


def _repair_mesh(mesh):
    work = bmesh.new()
    try:
        work.from_mesh(mesh)
        positions = {}
        ids = {}
        coordinates = []
        for vertex in work.verts:
            position = tuple(vertex.co)
            ident = positions.get(position)
            if ident is None:
                ident = positions[position] = len(coordinates)
                coordinates.append(position)
            ids[vertex] = ident
        faces = {}
        incidences = defaultdict(list)
        degenerates = []
        for face in work.faces:
            if len(face.verts) != 3:
                raise ValueError('O reparo exige primitivas formadas somente por triângulos.')
            a, b, c = (ids[vertex] for vertex in face.verts)
            area = _triangle_area(coordinates[a], coordinates[b], coordinates[c])
            if not area:
                degenerates.append(face)
                continue
            corners = (a, b), (b, c), (c, a)
            edges = tuple(_edge(x, y) for x, y in corners)
            faces[face] = tuple(sorted((a, b, c))), edges, area
            for edge, (x, y) in zip(edges, corners):
                incidences[edge].append((face, x < y))

        fins = set()
        decisions = []
        unresolved = repaired_edges = 0
        for edge, uses in incidences.items():
            if len(uses) <= 2:
                continue
            group, reason = _fin(edge, uses, incidences, faces)
            if group is None:
                unresolved += 1
            else:
                repaired_edges += 1
                fins.update(group)
            if len(decisions) < SAMPLE_LIMIT:
                decisions.append({'edgeLocalBlender': [coordinates[i] for i in edge],
                                  'incidentFaces': [face.index for face, _ in uses][:SAMPLE_LIMIT],
                                  'incidences': len(uses),
                                  'removedFaces': sorted(face.index for face in group)[:SAMPLE_LIMIT] if group else [],
                                  'reason': reason})
        removed = [*degenerates, *fins]
        report = {'mesh': mesh.name, 'before': len(work.faces), 'after': len(work.faces) - len(removed),
                  'degenerateFacesRemoved': len(degenerates),
                  'degenerateFaceSamples': sorted(face.index for face in degenerates[:SAMPLE_LIMIT]),
                  'finFacesRemoved': len(fins), 'finAreaRemoved': sum(faces[face][2] for face in fins),
                  'nonmanifoldEdgesBefore': repaired_edges + unresolved, 'nonmanifoldEdgesAfter': unresolved,
                  'edgeSamples': decisions}
        if removed:
            if not faces or report['after'] == 0:
                raise ValueError(f'{mesh.name}: o reparo deixaria a malha sem faces.')
            # Keep the source corner UV and material data on surviving faces.
            bmesh.ops.delete(work, geom=removed, context='FACES')
            work.to_mesh(mesh)
            mesh.update()
        return report
    finally:
        work.free()


def repair_meshes(objects):
    meshes = {obj.data for obj in objects}
    results = [_repair_mesh(mesh) for mesh in sorted(meshes, key=lambda mesh: mesh.name)]
    return {'method': 'exact-degenerates-and-isolated-fins', 'meshes': results,
            'degenerateFacesRemoved': sum(mesh['degenerateFacesRemoved'] for mesh in results),
            'finFacesRemoved': sum(mesh['finFacesRemoved'] for mesh in results),
            'nonmanifoldEdgesBefore': sum(mesh['nonmanifoldEdgesBefore'] for mesh in results),
            'nonmanifoldEdgesAfter': sum(mesh['nonmanifoldEdgesAfter'] for mesh in results)}
