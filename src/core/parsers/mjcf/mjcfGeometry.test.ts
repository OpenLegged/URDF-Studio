import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { createInlineMJCFMeshObject } from './mjcfGeometry.ts';

test('createInlineMJCFMeshObject returns null for collinear or non-finite inline vertex sets', () => {
  assert.equal(
    createInlineMJCFMeshObject({
      name: 'collinear-4',
      vertices: [0, 0, 0, 1, 0, 0, 2, 0, 0, 3, 0, 0],
    }),
    null,
  );

  assert.equal(
    createInlineMJCFMeshObject({
      name: 'nan-filtered-below-3',
      vertices: [0, 0, 0, 1, 0, 0, Number.NaN, 1, 0, Number.POSITIVE_INFINITY, 0, 1],
    }),
    null,
  );
});

test('createInlineMJCFMeshObject triangulates coplanar 4+ vertex polygons without ConvexHull crash', () => {
  const meshObject = createInlineMJCFMeshObject({
    name: 'planar-quad',
    vertices: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0.5, 0.5, 0],
  });

  assert.ok(meshObject instanceof THREE.Mesh);
  const positionAttr = meshObject.geometry.getAttribute('position');
  assert.equal(positionAttr.count, 4);
  assert.equal(meshObject.geometry.getIndex()?.count, 6);
});

test('createInlineMJCFMeshObject builds 3D convex hull for non-coplanar vertices', () => {
  const meshObject = createInlineMJCFMeshObject({
    name: 'tetrahedron',
    vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1],
  });

  assert.ok(meshObject instanceof THREE.Mesh);
  const positionAttr = meshObject.geometry.getAttribute('position');
  assert.ok(positionAttr.count >= 12);
});
