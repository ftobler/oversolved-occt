// Load the built module in node and drive the paths Oversolved depends on:
// construction, a boolean, mass properties, a STEP round trip through the
// in-memory FS with the transfer map's per-face ids, a C++ exception crossing
// into JS, the bulk mesh and face facts readers against their per-call
// equivalents, and a probe that no registered member names an unbound type. A green
// run means the artifact links, instantiates and computes, not that every
// binding is right; that is the consumer's test suite's job.
//
// Usage: node scripts/smoke.mjs <dist dir>

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkBound, registeredSurface } from './bound.mjs'

const dist = path.resolve(process.argv[2] ?? 'tmp/dist')
const { default: occt } = await import(pathToFileURL(path.join(dist, 'occt.js')).href)
const oc = await occt()

// The link's -sSTACK_SIZE is the r2 fix for deep modeling calls (see justfile);
// read it back from the module, so dropping the flag cannot stay green.
const stackBytes = oc._emscripten_stack_get_base() - oc._emscripten_stack_get_end()
assert.equal(stackBytes, 5 * 1024 * 1024, `stack is 5 MB (found ${stackBytes})`)
console.log(`stack: ${stackBytes / 1024 / 1024} MB`)

function volume(shape) {
  const props = new oc.GProp_GProps_1()
  oc.BRepGProp.VolumeProperties_1(shape, props, false, false, false)
  const mass = props.Mass()
  props.delete()
  return mass
}

// A 10 x 20 x 30 box minus a radius 2 cylinder standing on its corner edge:
// a quarter of the cylinder lies inside the box.
const progress = new oc.Message_ProgressRange_1()
const box = new oc.BRepPrimAPI_MakeBox_2(10, 20, 30)
const cylinder = new oc.BRepPrimAPI_MakeCylinder_1(2, 30)
const cut = new oc.BRepAlgoAPI_Cut_3(box.Shape(), cylinder.Shape(), progress)
const expected = 10 * 20 * 30 - (Math.PI * 2 * 2 * 30) / 4
assert.ok(Math.abs(volume(cut.Shape()) - expected) < 1e-6, 'box minus cylinder volume')
console.log(`boolean: volume ${volume(cut.Shape()).toFixed(6)} as expected`)

// The identity hash the kernel buckets sub-shapes by: a stable, bounded int.
// OCCT 7.8 dropped the member, so the binding is hand-written (manual.cpp).
// It follows IsSame: orientation is ignored, the location is not.
const SHAPE_HASH_UPPER = 2147483647
const cutShape = cut.Shape()
const hash = cutShape.HashCode(SHAPE_HASH_UPPER)
assert.ok(Number.isInteger(hash) && hash >= 1 && hash <= SHAPE_HASH_UPPER,
  `TopoDS_Shape.HashCode in [1, ${SHAPE_HASH_UPPER}]: ${hash}`)
assert.equal(cutShape.HashCode(SHAPE_HASH_UPPER), hash, 'HashCode is stable')
assert.equal(cutShape.Reversed().HashCode(SHAPE_HASH_UPPER), hash, 'HashCode ignores orientation')
const movedTrsf = new oc.gp_Trsf_1()
movedTrsf.SetTranslation_1(new oc.gp_Vec_4(1, 2, 3))
const movedShape = cutShape.Moved(new oc.TopLoc_Location_4(movedTrsf), false)
assert.ok(!movedShape.IsSame(cutShape), 'the moved shape is not the same')
assert.notEqual(movedShape.HashCode(SHAPE_HASH_UPPER), hash, 'HashCode folds in the location')
console.log(`hash: ${hash} in [1, ${SHAPE_HASH_UPPER}], stable, orientation-free, location-aware`)

// A circular face pcurve hands back a gp_Circ2d: the cut's planar caps carry
// the radius 2 circle of the cylindrical face.
let pcurveCircle = null
const faceWalk = new oc.TopExp_Explorer_2(cutShape, oc.TopAbs_ShapeEnum.TopAbs_FACE,
  oc.TopAbs_ShapeEnum.TopAbs_SHAPE)
for (; faceWalk.More() && pcurveCircle === null; faceWalk.Next()) {
  const face = oc.TopoDS.Face_1(faceWalk.Current())
  const edgeWalk = new oc.TopExp_Explorer_2(face, oc.TopAbs_ShapeEnum.TopAbs_EDGE,
    oc.TopAbs_ShapeEnum.TopAbs_SHAPE)
  for (; edgeWalk.More() && pcurveCircle === null; edgeWalk.Next()) {
    const pcurve = new oc.BRepAdaptor_Curve2d_2(oc.TopoDS.Edge_1(edgeWalk.Current()), face)
    if (pcurve.GetType() === oc.GeomAbs_CurveType.GeomAbs_Circle) pcurveCircle = pcurve.Circle()
    pcurve.delete()
  }
}
assert.ok(pcurveCircle !== null, 'a circular face pcurve yields gp_Circ2d')
const pcurveRadius = pcurveCircle.Radius()
assert.ok(Math.abs(pcurveRadius - 2) < 1e-9, `pcurve radius ${pcurveRadius}`)
pcurveCircle.delete()

// ShapeFix_Shape's substitution context is a ShapeBuild_ReShape.
const fix = new oc.ShapeFix_Shape_2(cutShape)
const context = fix.Context()
assert.ok(!context.IsNull(), 'ShapeFix_Shape.Context() is a ShapeBuild_ReShape')
context.delete()
fix.delete()
console.log(`surface: gp_Circ2d radius ${pcurveRadius}, ShapeFix_Shape.Context() present`)

// Two fused cylinders with every edge filleted: the operation whose call chain
// needed the 5 MB stack rather than the 64 KB default.
const crossingAxis = new oc.gp_Ax2_4(new oc.gp_Pnt_3(0, 0, 10), new oc.gp_Dir_5(1, 0, 0))
const crossing = new oc.BRepPrimAPI_MakeCylinder_3(crossingAxis, 3, 30)
const fused = new oc.BRepAlgoAPI_Fuse_3(cylinder.Shape(), crossing.Shape(), progress).Shape()
const fillet = new oc.BRepFilletAPI_MakeFillet(fused, oc.ChFi3d_FilletShape.ChFi3d_Rational)
const filletEdges = new oc.TopExp_Explorer_2(fused, oc.TopAbs_ShapeEnum.TopAbs_EDGE,
  oc.TopAbs_ShapeEnum.TopAbs_SHAPE)
let filletEdgeCount = 0
for (; filletEdges.More(); filletEdges.Next()) {
  fillet.Add_2(0.5, oc.TopoDS.Edge_1(filletEdges.Current()))
  filletEdgeCount++
}
fillet.Build(progress)
assert.ok(fillet.IsDone(), 'fillet over two fused cylinders')
assert.ok(volume(fillet.Shape()) > 0, 'the fillet result has volume')
console.log(`fillet: ${filletEdgeCount} edges over two fused cylinders`)

// STEP out and back in through MEMFS keeps the solid.
const writer = new oc.STEPControl_Writer_1()
writer.Transfer_1(cut.Shape(), oc.STEPControl_StepModelType.STEPControl_AsIs, true, progress)
assert.equal(writer.Write('/smoke.step'), oc.IFSelect_ReturnStatus.IFSelect_RetDone, 'STEP write')
const reader = new oc.STEPControl_Reader_1()
assert.equal(reader.ReadFile_1('/smoke.step'), oc.IFSelect_ReturnStatus.IFSelect_RetDone, 'STEP read')
reader.TransferRoots(progress)
const readShape = reader.OneShape()
assert.ok(Math.abs(volume(readShape) - expected) < 1e-3, 'STEP round trip volume')
console.log(`step: ${oc.FS.readFile('/smoke.step').length} bytes, round trip keeps the volume`)

// Every face the read produced has the `#N` it was written as. The transfer
// map hands the model and the binders back as their base classes; Result() and
// IdentLabel() are the hand-written widenings that read them.
const wsHandle = reader.WS()
const modelHandle = reader.Model()
const readerHandle = wsHandle.get().TransferReader()
const processHandle = readerHandle.get().TransientProcess()
const model = modelHandle.get()
const transferMap = processHandle.get()
const entityIds = []
let entries = 0
try {
  entries = transferMap.NbMapped()
  for (let i = 1; i <= entries; i++) {
    const binderHandle = transferMap.MapItem(i)
    if (binderHandle.IsNull()) {
      binderHandle.delete()
      continue
    }
    const binder = binderHandle.get()
    const result = binder.Result()
    if (result === undefined) {
      binderHandle.delete()
      continue
    }
    if (result.ShapeType() === oc.TopAbs_ShapeEnum.TopAbs_FACE) {
      const entity = transferMap.Mapped(i)
      if (!entity.IsNull()) entityIds.push(model.IdentLabel(entity))
      entity.delete()
    }
    result.delete()
    binderHandle.delete()
  }
} finally {
  // `get()` returns a borrowed view of the handle's object: never delete those.
  processHandle.delete()
  readerHandle.delete()
  modelHandle.delete()
  wsHandle.delete()
}
const faceExp = new oc.TopExp_Explorer_2(readShape, oc.TopAbs_ShapeEnum.TopAbs_FACE,
  oc.TopAbs_ShapeEnum.TopAbs_SHAPE)
let faceCount = 0
for (; faceExp.More(); faceExp.Next()) faceCount++
assert.equal(entityIds.length, faceCount, 'every read face has a STEP entity id')
assert.equal(new Set(entityIds).size, entityIds.length, 'STEP entity ids are distinct')
assert.ok(entityIds.every((id) => id > 0), 'STEP entity ids are the file\'s #N')
console.log(`transfer map: ${faceCount} faces, ${entries} entries, ids ${entityIds.join(',')}`)

// ─── OversolvedStepCaf ───

// The colour-aware read (bindings/oversolved_caf.cpp) must hand back the same
// shape and transfer map as the plain reader: the kernel names imported faces
// by their `#N`, so those names may not change when it switches readers.

// Per face in explorer order the `#N` it was read from, through a reader's
// WS() and Model(), as the kernel walks them.
function faceLabelsInExplorerOrder(source, shape) {
  const ws = source.WS()
  const modelH = source.Model()
  const trH = ws.get().TransferReader()
  const tpH = trH.get().TransientProcess()
  const tp = tpH.get()
  const pairs = []
  try {
    for (let i = 1; i <= tp.NbMapped(); i++) {
      const binderH = tp.MapItem(i)
      const result = binderH.IsNull() ? undefined : binderH.get().Result()
      binderH.delete()
      if (result === undefined) continue
      if (result.ShapeType() !== oc.TopAbs_ShapeEnum.TopAbs_FACE) {
        result.delete()
        continue
      }
      const entity = tp.Mapped(i)
      pairs.push([result, entity.IsNull() ? 0 : modelH.get().IdentLabel(entity)])
      entity.delete()
    }
    const labels = []
    const exp = new oc.TopExp_Explorer_2(shape, oc.TopAbs_ShapeEnum.TopAbs_FACE,
      oc.TopAbs_ShapeEnum.TopAbs_SHAPE)
    for (; exp.More(); exp.Next()) {
      const hit = pairs.find(([face]) => face.IsSame(exp.Current()))
      labels.push(hit ? hit[1] : 0)
    }
    exp.delete()
    return labels
  } finally {
    for (const [face] of pairs) face.delete()
    tpH.delete()
    trH.delete()
    modelH.delete()
    ws.delete()
  }
}

function readCaf(file) {
  const caf = new oc.OversolvedStepCaf()
  assert.equal(caf.ReadFile(file), oc.IFSelect_ReturnStatus.IFSelect_RetDone, `CAF read ${file}`)
  assert.ok(caf.Transfer(), `CAF transfer ${file}`)
  return caf
}

function countOf(shape, type) {
  const exp = new oc.TopExp_Explorer_2(shape, type, oc.TopAbs_ShapeEnum.TopAbs_SHAPE)
  let n = 0
  for (; exp.More(); exp.Next()) n++
  exp.delete()
  return n
}

const hex = (c) => (c < 0 ? '-1' : `#${c.toString(16).padStart(6, '0')}`)

function faceShapes(shape) {
  const faces = []
  const exp = new oc.TopExp_Explorer_2(shape, oc.TopAbs_ShapeEnum.TopAbs_FACE, oc.TopAbs_ShapeEnum.TopAbs_SHAPE)
  for (; exp.More(); exp.Next()) faces.push(exp.Current())
  exp.delete()
  return faces
}

function area(face) {
  const props = new oc.GProp_GProps_1()
  oc.BRepGProp.SurfaceProperties_1(face, props, false, false)
  const mass = props.Mass()
  props.delete()
  return mass
}

// The uncoloured round-trip file: same labels and volume as the plain read,
// and no colour anywhere.
{
  const plainLabels = faceLabelsInExplorerOrder(reader, readShape)
  const caf = readCaf('/smoke.step')
  const cafShape = caf.OneShape()
  assert.equal(cafShape.ShapeType(), readShape.ShapeType(), 'CAF and plain OneShape have the same type')
  assert.deepEqual(faceLabelsInExplorerOrder(caf, cafShape), plainLabels,
    'face -> #N through OversolvedStepCaf equals the plain reader, face for face')
  assert.ok(Math.abs(volume(cafShape) - volume(readShape)) < 1e-9, 'CAF and plain read give the same volume')
  const { faceColor, solidColor } = caf.Colors(cafShape)
  assert.ok(faceColor instanceof Int32Array && solidColor instanceof Int32Array, 'colours are Int32Arrays')
  assert.equal(faceColor.length, plainLabels.length, 'one colour per face')
  assert.equal(solidColor.length, countOf(cafShape, oc.TopAbs_ShapeEnum.TopAbs_SOLID), 'one colour per solid')
  assert.ok([...faceColor, ...solidColor].every((c) => c === -1), 'an uncoloured file reports -1 everywhere')
  cafShape.delete()
  caf.delete()
  console.log(`step caf: ${plainLabels.length} face labels equal the plain read, no colours`)
}

// A coloured file written through XCAF: a mid grey part, so a linear/sRGB
// mix-up cannot pass (linear would read back as about #373737), and one face
// in its own colour.
{
  const SOLID = 0x808080
  const FACE = 0x3366cc
  // A face whose area no other face shares, so the read can be matched to it.
  const writtenAreas = faceShapes(cut.Shape()).map(area)
  const FACE_INDEX = 1 + writtenAreas.findIndex((a) => writtenAreas.filter((b) => Math.abs(a - b) < 1e-6).length === 1)
  assert.ok(FACE_INDEX > 0, 'the cut has a face of unique area')
  assert.ok(oc.OversolvedStepCaf.WriteColoredForTest(cut.Shape(), '/smoke-color.step', SOLID, FACE_INDEX,
    FACE, 'smoke part'), 'coloured STEP write')
  const text = new TextDecoder().decode(oc.FS.readFile('/smoke-color.step'))
  assert.match(text, /COLOUR_RGB\('[^']*',0\.50196/, 'the file carries the grey as sRGB 128/255')

  const caf = readCaf('/smoke-color.step')
  const shape = caf.OneShape()
  assert.ok(Math.abs(volume(shape) - expected) < 1e-3, 'coloured round trip keeps the volume')
  const labels = faceLabelsInExplorerOrder(caf, shape)
  assert.ok(labels.every((id) => id > 0) && new Set(labels).size === labels.length,
    'every face of the coloured read has its own #N')
  const { faceColor, solidColor } = caf.Colors(shape)
  assert.ok(solidColor.length > 0 && solidColor.every((c) => c === SOLID),
    `the solid colour comes back as written, sRGB: ${[...solidColor].map(hex)}`)
  // The read may order faces differently from the write, so the coloured face
  // is told apart by its area.
  const areas = faceShapes(shape).map(area)
  const coloured = areas.findIndex((a) => Math.abs(a - writtenAreas[FACE_INDEX - 1]) < 1e-6)
  assert.ok(coloured >= 0, 'the coloured face is in the read')
  const wanted = areas.map((_, i) => hex(i === coloured ? FACE : SOLID))
  assert.deepEqual([...faceColor].map(hex), wanted, 'the coloured face has its colour, the others the solid\'s')
  assert.deepEqual(caf.Names(shape), [...solidColor].map(() => 'smoke part'), 'the solid carries its part name')
  shape.delete()
  caf.delete()
  console.log(`step caf: solid ${hex(SOLID)}, face ${FACE_INDEX} ${hex(FACE)}, others inherit; names read`)
}

// ─── end OversolvedStepCaf ───

// A degenerate edge throws StdFail_NotDone in C++; it must surface in JS as an
// exception the consumer can name.
const p = new oc.gp_Pnt_3(1, 2, 3)
const edge = new oc.BRepBuilderAPI_MakeEdge_3(p, p)
let thrown = null
try {
  edge.Edge()
} catch (e) {
  thrown = e
}
assert.ok(thrown instanceof WebAssembly.Exception, 'a C++ throw arrives as a WebAssembly.Exception')
const [type, message] = oc.getExceptionMessage(thrown)
oc.decrementExceptionRefcount(thrown)
assert.equal(type, 'StdFail_NotDone', 'the exception names its C++ type')
console.log(`exceptions: ${type} (${message}) surfaces in JS`)

// ─── bulk mesh and face facts (bindings/oversolved_mesh.cpp) ───

// The bulk readers must return what the consumer's per-call readers return,
// number for number: these references are those readers, written against the
// generated bindings the way Oversolved calls them.
const facesOf = (shape) => {
  const faces = []
  const walk = new oc.TopExp_Explorer_2(shape, oc.TopAbs_ShapeEnum.TopAbs_FACE,
    oc.TopAbs_ShapeEnum.TopAbs_SHAPE)
  for (; walk.More(); walk.Next()) faces.push(oc.TopoDS.Face_1(walk.Current()))
  walk.delete()
  return faces
}
const isReversedFace = (face) =>
  face.Orientation_1().value === oc.TopAbs_Orientation.TopAbs_REVERSED.value

// tessellateFace: nodes moved by the location, 0-based triangles, the winding
// flipped on a REVERSED face; null when the face has no triangulation.
function referenceFaceMesh(face) {
  const loc = new oc.TopLoc_Location_1()
  const handle = oc.BRep_Tool.Triangulation(face, loc, 0)
  if (handle.IsNull()) {
    handle.delete()
    loc.delete()
    return null
  }
  const poly = handle.get()
  const trsf = loc.Transformation()
  const nodes = []
  for (let i = 1; i <= poly.NbNodes(); i++) {
    const n = poly.Node(i)
    n.Transform(trsf)
    nodes.push(n.X(), n.Y(), n.Z())
    n.delete()
  }
  const reverse = isReversedFace(face)
  const triangles = []
  for (let i = 1; i <= poly.NbTriangles(); i++) {
    const t = poly.Triangle(i)
    const [a, b, c] = [t.Value(1) - 1, t.Value(2) - 1, t.Value(3) - 1]
    t.delete()
    triangles.push(...(reverse ? [a, c, b] : [a, b, c]))
  }
  trsf.delete()
  handle.delete()
  loc.delete()
  return { nodes, triangles }
}

// MeshShape meshes the whole cut once; the move shares that triangulation
// under a translation, so its faces read back in world coordinates.
assert.equal(oc.OversolvedMesh.MeshShape(cutShape, 0.1, false, 0.5), true, 'OversolvedMesh.MeshShape')
let reversedSeen = 0
let meshNodes = 0
for (const [shape, moved] of [[cutShape, false], [movedShape, true]]) {
  const faces = facesOf(shape)
  const bulk = oc.OversolvedMesh.ShapeTriangulation(shape)
  assert.equal(bulk.faceCount, faces.length, 'ShapeTriangulation face count')
  assert.ok(bulk.nodes instanceof Float64Array && bulk.triangles instanceof Int32Array,
    'ShapeTriangulation arrays are Float64Array and Int32Array')
  assert.equal(bulk.nodeStart.length, faces.length + 1, 'nodeStart has faceCount + 1 entries')
  assert.equal(bulk.triStart.length, faces.length + 1, 'triStart has faceCount + 1 entries')
  assert.ok(bulk.nodeStart[0] === 0 && bulk.triStart[0] === 0, 'offsets start at 0')
  assert.equal(bulk.nodeStart[faces.length] * 3, bulk.nodes.length, 'nodeStart ends at the nodes')
  assert.equal(bulk.triStart[faces.length] * 3, bulk.triangles.length, 'triStart ends at the triangles')
  faces.forEach((face, f) => {
    assert.ok(bulk.nodeStart[f] <= bulk.nodeStart[f + 1] && bulk.triStart[f] <= bulk.triStart[f + 1],
      'offsets are monotonic')
    const ref = referenceFaceMesh(face)
    const one = oc.OversolvedMesh.FaceTriangulation(face)
    assert.ok(ref !== null && one !== null, 'every face of the meshed cut has a triangulation')
    assert.deepEqual([...one.nodes], ref.nodes, `FaceTriangulation nodes, face ${f}`)
    assert.deepEqual([...one.triangles], ref.triangles, `FaceTriangulation triangles, face ${f}`)
    assert.deepEqual([...bulk.nodes.subarray(3 * bulk.nodeStart[f], 3 * bulk.nodeStart[f + 1])],
      ref.nodes, `ShapeTriangulation nodes, face ${f}`)
    assert.deepEqual([...bulk.triangles.subarray(3 * bulk.triStart[f], 3 * bulk.triStart[f + 1])],
      ref.triangles, `ShapeTriangulation triangles, face ${f}`)
    if (isReversedFace(face)) reversedSeen++
    if (!moved) meshNodes += ref.nodes.length / 3
  })
  if (moved) {
    const base = oc.OversolvedMesh.ShapeTriangulation(cutShape)
    assert.equal(base.nodes.length, bulk.nodes.length, 'the move shares the triangulation')
    const offset = [1, 2, 3]
    assert.ok(bulk.nodes.every((x, i) => Math.abs(x - base.nodes[i] - offset[i % 3]) < 1e-9),
      'the moved shape\'s nodes are in world coordinates')
  }
}
assert.ok(reversedSeen > 0, 'a REVERSED face was compared')
const unmeshedBox = new oc.BRepPrimAPI_MakeBox_2(1, 2, 3)
const unmeshedFace = facesOf(unmeshedBox.Shape())[0]
assert.equal(oc.OversolvedMesh.FaceTriangulation(unmeshedFace), null, 'an unmeshed face reads as null')
const unmeshed = oc.OversolvedMesh.ShapeTriangulation(unmeshedBox.Shape())
assert.ok(unmeshed.faceCount === 6 && unmeshed.nodes.length === 0 && unmeshed.triStart[6] === 0,
  'unmeshed faces are empty blocks')
console.log(`bulk mesh: ${meshNodes} nodes match the per-call read, ${reversedSeen} reversed faces, moved copy in world coordinates`)

// The facts row as the consumer's faceSurfaceTypeAndNormal, faceCentroid,
// faceArea, faceSurfaceFrame and faceCylinderAxis compute it, NaN for absent.
const S = oc.GeomAbs_SurfaceType
function referenceFacts(face) {
  const row = new Array(oc.OversolvedFaceFacts.Stride()).fill(NaN)
  const xyz = (slot, p) => { row[slot] = p.X(); row[slot + 1] = p.Y(); row[slot + 2] = p.Z(); p.delete() }
  const adaptor = new oc.BRepAdaptor_Surface_2(face, true)
  const type = adaptor.GetType().value
  row[0] = type
  const props = new oc.GProp_GProps_1()
  oc.BRepGProp.SurfaceProperties_1(face, props, false, false)
  xyz(1, props.CentreOfMass())
  row[4] = props.Mass()
  props.delete()
  const u = (adaptor.FirstUParameter() + adaptor.LastUParameter()) / 2
  const v = (adaptor.FirstVParameter() + adaptor.LastVParameter()) / 2
  const slProps = new oc.BRepLProp_SLProps_1(adaptor, u, v, 1, 1e-9)
  const sign = isReversedFace(face) ? -1 : 1
  if (slProps.IsNormalDefined()) {
    const n = slProps.Normal()
    row[5] = n.X() * sign; row[6] = n.Y() * sign; row[7] = n.Z() * sign
    n.delete()
  }
  slProps.delete()
  row[8] = sign < 0 ? 1 : 0
  const frame = (surface) => {
    const axis = surface.Axis()
    xyz(9, axis.Direction())
    axis.delete()
    const pos = surface.Position()
    xyz(12, pos.Location())
    pos.delete()
  }
  if (type === S.GeomAbs_Cylinder.value) {
    const cyl = adaptor.Cylinder()
    frame(cyl)
    row[15] = cyl.Radius()
    cyl.delete()
    const p = new oc.gp_Pnt_1()
    const du = new oc.gp_Vec_1()
    const dv = new oc.gp_Vec_1()
    adaptor.D1(u, v, p, du, dv)
    const [x, y, z] = [dv.X(), dv.Y(), dv.Z()]
    const len = Math.sqrt(x * x + y * y + z * z)
    if (!(len < 1e-12)) { row[18] = x / len; row[19] = y / len; row[20] = z / len }
    p.delete(); du.delete(); dv.delete()
  } else if (type === S.GeomAbs_Cone.value) {
    const cone = adaptor.Cone()
    frame(cone)
    row[15] = cone.RefRadius()
    row[16] = Math.abs(cone.SemiAngle())
    cone.delete()
  } else if (type === S.GeomAbs_Sphere.value) {
    const sphere = adaptor.Sphere()
    row[9] = 0; row[10] = 0; row[11] = 1
    const pos = sphere.Position()
    xyz(12, pos.Location())
    pos.delete()
    row[15] = sphere.Radius()
    sphere.delete()
  } else if (type === S.GeomAbs_Torus.value) {
    const torus = adaptor.Torus()
    frame(torus)
    row[15] = torus.MajorRadius()
    row[17] = torus.MinorRadius()
    torus.delete()
  }
  adaptor.delete()
  return row
}

const stride = oc.OversolvedFaceFacts.Stride()
assert.equal(stride, 21, 'OversolvedFaceFacts.Stride')
const factShapes = [
  ['cut', cutShape],
  ['moved cut', movedShape],
  ['cone', new oc.BRepPrimAPI_MakeCone_1(3, 1, 4).Shape()],
  ['sphere', new oc.BRepPrimAPI_MakeSphere_1(2.5).Shape()],
  ['torus', new oc.BRepPrimAPI_MakeTorus_1(5, 1.5).Shape()],
]
const typesSeen = new Set()
let planes = 0
let cutCylinders = 0
for (const [label, shape] of factShapes) {
  const faces = facesOf(shape)
  const { faceCount, facts } = oc.OversolvedFaceFacts.Read(shape)
  assert.ok(facts instanceof Float64Array, 'facts is a Float64Array')
  assert.equal(faceCount, faces.length, `${label}: face count`)
  assert.equal(facts.length, faceCount * stride, `${label}: facts length`)
  faces.forEach((face, f) => {
    const row = facts.subarray(f * stride, (f + 1) * stride)
    const ref = referenceFacts(face)
    // Object.is: exact, and NaN equals NaN.
    ref.forEach((value, slot) => assert.ok(Object.is(row[slot], value),
      `${label} face ${f} slot ${slot}: ${row[slot]} is the per-call ${value}`))
    typesSeen.add(row[0])
    if (row[0] === S.GeomAbs_Plane.value) {
      planes++
      assert.ok(row.subarray(9, 21).every(Number.isNaN), `${label}: a planar face has no frame`)
    }
    if (label === 'cut' && row[0] === S.GeomAbs_Cylinder.value) {
      assert.equal(row[15], 2, 'the cut\'s cylindrical face has radius 2')
      cutCylinders++
    }
  })
}
assert.equal(cutCylinders, 1, 'the cut has one cylindrical face')
for (const t of ['Plane', 'Cylinder', 'Cone', 'Sphere', 'Torus']) {
  assert.ok(typesSeen.has(S[`GeomAbs_${t}`].value), `facts covered a ${t} face`)
}
console.log(`face facts: ${factShapes.length} shapes, ${planes} planar faces, every slot equals the per-call read`)

// Not an assert: the per-call against the bulk read of a finer mesh, so a
// regression on either side shows in the CI log.
const fine = new oc.BRepBuilderAPI_Copy_2(cutShape, true, false).Shape()
assert.equal(oc.OversolvedMesh.MeshShape(fine, 0.001, false, 0.02), true, 'fine MeshShape')
let started = performance.now()
let perCallNodes = 0
for (const face of facesOf(fine)) perCallNodes += referenceFaceMesh(face).nodes.length / 3
const perCallMs = performance.now() - started
started = performance.now()
const fineBulk = oc.OversolvedMesh.ShapeTriangulation(fine)
const bulkMs = performance.now() - started
assert.equal(fineBulk.nodes.length / 3, perCallNodes, 'fine mesh: same node count both ways')
console.log(`mesh timing: ${perCallNodes} nodes, ${fineBulk.triangles.length / 3} triangles, per-call ${perCallMs.toFixed(1)} ms, bulk ${bulkMs.toFixed(1)} ms`)


// ─── hidden line removal (bindings/oversolved_hlr.cpp) ───

// OversolvedHlr.Project returns one row per output piece with the input edge or
// face it came from. These cases pin the contract the kernel reads: the frame,
// the class bits, the curve encoding, and the source index against the edge and
// face order the kernel itself walks (first occurrence, IsSame dedupe).
const HLR_VISIBLE = 1
const HLR_SHARP = 2
const HLR_SMOOTH = 4
const HLR_SEWN = 8
const HLR_OUTLINE = 16
const HLR_HIDDEN_PIECES = 1
const HLR_SMOOTH_PIECES = 2
const HLR_SEWN_PIECES = 4
const HLR_OUTLINE_PIECES = 8

const pnt = (x, y, z) => new oc.gp_Pnt_3(x, y, z)
const dir = (x, y, z) => new oc.gp_Dir_5(x, y, z)

// The kernel's canonical order: explorer visits, first occurrence, IsSame.
function uniqueOf(shape, type) {
  const seen = []
  const walk = new oc.TopExp_Explorer_2(shape, type, oc.TopAbs_ShapeEnum.TopAbs_SHAPE)
  for (; walk.More(); walk.Next()) {
    if (!seen.some((other) => other.IsSame(walk.Current()))) seen.push(walk.Current())
  }
  walk.delete()
  return seen
}

function curveKindOf(edge) {
  const adaptor = new oc.BRepAdaptor_Curve_2(oc.TopoDS.Edge_1(edge))
  const type = adaptor.GetType().value
  adaptor.delete()
  return type
}

function surfaceKindOf(face) {
  const adaptor = new oc.BRepAdaptor_Surface_2(oc.TopoDS.Face_1(face), true)
  const type = adaptor.GetType().value
  adaptor.delete()
  return type
}

function projectShapes(shapes, origin, toViewer, xDir, algo, flags, chordTol = 0.05) {
  const list = new oc.TopTools_ListOfShape_1()
  for (const shape of shapes) list.Append_1(shape)
  const result = oc.OversolvedHlr.Project(list, pnt(...origin), dir(...toViewer), dir(...xDir), algo,
    flags, chordTol, 0.3)
  list.delete()
  return result
}

function hlrRows(result) {
  const out = []
  for (let i = 0; i < result.segClass.length; i++) {
    const start = result.segParamStart[i]
    out.push({
      cls: result.segClass[i],
      shape: result.segShape[i],
      kind: result.segSourceKind[i],
      source: result.segSource[i],
      curve: result.segCurve[i],
      params: result.params.subarray(start, result.segParamStart[i + 1]),
    })
  }
  out.ms = result.ms  // the call's wall time, for the case's timing line
  return out
}

const hlrVisible = (row) => (row.cls & HLR_VISIBLE) !== 0

// The length a row draws, as the consumer measures it.
function rowLength(row) {
  const p = row.params
  if (row.curve === 0) return Math.hypot(p[2] - p[0], p[3] - p[1])
  if (row.curve === 1) return p[2] * Math.abs(p[4] - p[3])
  if (row.curve === 3) {
    let total = 0
    for (let k = 1; k < p[0]; k++) total += Math.hypot(p[2 * k + 2] - p[2 * k], p[2 * k + 3] - p[2 * k + 1])
    return total
  }
  // ellipse: sample the contract's parameterisation
  const [cx, cy, a, b, rot, t0, t1] = p
  const at = (t) => [cx + a * Math.cos(t) * Math.cos(rot) - b * Math.sin(t) * Math.sin(rot),
    cy + a * Math.cos(t) * Math.sin(rot) + b * Math.sin(t) * Math.cos(rot)]
  let total = 0
  let previous = at(t0)
  for (let k = 1; k <= 200; k++) {
    const next = at(t0 + ((t1 - t0) * k) / 200)
    total += Math.hypot(next[0] - previous[0], next[1] - previous[1])
    previous = next
  }
  return total
}

const lengthOf = (rows) => rows.reduce((sum, row) => sum + rowLength(row), 0)

function linearLength(shape) {
  if (shape.IsNull()) return 0
  const props = new oc.GProp_GProps_1()
  oc.BRepGProp.LinearProperties(shape, props, false, false)
  const mass = props.Mass()
  props.delete()
  return mass
}

// A 10 mm box from the front: four visible sharp edges of the 10 x 10 square,
// every source a real edge of the box.
{
  const box = new oc.BRepPrimAPI_MakeBox_2(10, 10, 10).Shape()
  const edges = uniqueOf(box, oc.TopAbs_ShapeEnum.TopAbs_EDGE)
  assert.equal(edges.length, 12, 'a 10 mm box has 12 edges')

  const front = hlrRows(projectShapes([box], [0, 0, 0], [0, 0, 1], [1, 0, 0], 0, 0))
  assert.equal(front.length, 4, 'the front of a box is four pieces')
  for (const row of front) {
    assert.ok(row.cls === (HLR_VISIBLE | HLR_SHARP), `box front piece is visible sharp, not ${row.cls}`)
    assert.equal(row.kind, 0, 'a box edge is a real edge, not an outline')
    assert.equal(row.shape, 0, 'the box is shape 0')
    assert.equal(row.curve, 0, 'a projected box edge is a line')
    assert.ok(row.source >= 0 && row.source < edges.length, `source ${row.source} is a box edge index`)
  }
  const frontLength = lengthOf(front)
  assert.ok(Math.abs(frontLength - 40) < 1e-9, `the square is 40 mm around, not ${frontLength}`)
  const corners = new Set()
  for (const row of front) {
    corners.add(`${row.params[0].toFixed(9)},${row.params[1].toFixed(9)}`)
    corners.add(`${row.params[2].toFixed(9)},${row.params[3].toFixed(9)}`)
  }
  assert.equal(corners.size, 4, 'the four pieces form one square')

  // With hidden pieces on, the four back edges come back hidden and land on the
  // same four lines as the front ones.
  const all = hlrRows(projectShapes([box], [0, 0, 0], [0, 0, 1], [1, 0, 0], 0, HLR_HIDDEN_PIECES))
  assert.equal(all.length, 8, 'four front and four back edges')
  const visible = all.filter(hlrVisible)
  const hidden = all.filter((row) => !hlrVisible(row))
  assert.equal(visible.length, 4, 'four visible pieces')
  assert.equal(hidden.length, 4, 'four hidden pieces')
  const lineKey = (row) => [row.params[0], row.params[1], row.params[2], row.params[3]]
    .map((v) => v.toFixed(9)).sort().join(',')
  const visibleLines = new Set(visible.map(lineKey))
  for (const row of hidden) {
    assert.ok(visibleLines.has(lineKey(row)), 'a hidden back edge lands on its front edge')
    assert.equal(row.cls, HLR_SHARP, 'a hidden back edge is hidden sharp')
    assert.equal(row.kind, 0, 'a back edge is a real edge')
  }
  assert.equal(new Set(hidden.map((row) => row.source)).size, 4, 'four distinct back edges')
  box.delete()
  console.log(`hlr box: 4 visible sharp edges, 40 mm, 4 hidden edges on the same lines (${all.ms.toFixed(1)} ms)`)
}

// A plate with a through hole along Z. Down its own axis a hole has no
// silhouette (the whole wall is seen edge-on, so OCCT's contour is empty), so
// the top view can only show the two rim circles as edges. The side view is the
// one that yields the wall's hidden silhouette lines, from the face, not an edge.
{
  const plate = new oc.BRepPrimAPI_MakeBox_2(20, 20, 10).Shape()
  // The seam at 45 degrees keeps it off the silhouette, so both silhouette
  // lines are internal outlines rather than the seam edge.
  const drill = new oc.BRepPrimAPI_MakeCylinder_3(new oc.gp_Ax2_2(pnt(10, 10, -1), dir(0, 0, 1), dir(1, 1, 0)), 3, 12)
  const progressRange = new oc.Message_ProgressRange_1()
  const holed = new oc.BRepAlgoAPI_Cut_3(plate, drill.Shape(), progressRange).Shape()
  progressRange.delete()

  const faces = uniqueOf(holed, oc.TopAbs_ShapeEnum.TopAbs_FACE)
  const wall = faces.findIndex((face) => surfaceKindOf(face) === oc.GeomAbs_SurfaceType.GeomAbs_Cylinder.value)
  assert.ok(wall > 0, `the hole has a cylindrical face, at ${wall}`)

  const top = hlrRows(projectShapes([holed], [0, 0, 0], [0, 0, 1], [1, 0, 0], 0,
    HLR_HIDDEN_PIECES | HLR_OUTLINE_PIECES))
  assert.equal(top.filter((row) => row.kind === 1).length, 0,
    'down its axis a hole has no silhouette, only its two rims')
  const rims = top.filter((row) => row.curve === 1)
  assert.equal(rims.length, 2, 'the top and bottom rim circles')
  const visibleRim = rims.filter(hlrVisible)
  const hiddenRim = rims.filter((row) => !hlrVisible(row))
  assert.equal(visibleRim.length, 1, 'the near rim is visible')
  assert.equal(hiddenRim.length, 1, 'the far rim is hidden')
  for (const rim of rims) {
    assert.equal(rim.kind, 0, 'a rim is a real edge')
    assert.equal(rim.cls & HLR_SHARP, HLR_SHARP, 'a rim is a sharp edge')
    assert.ok(Math.abs(rim.params[2] - 3) < 1e-9, `the rim radius is 3, not ${rim.params[2]}`)
    assert.ok(Math.abs(rim.params[0] - 10) < 1e-9 && Math.abs(rim.params[1] - 10) < 1e-9,
      'the rim is centred on the hole')
    assert.ok(rim.source >= 0 && rim.source < uniqueOf(holed, oc.TopAbs_ShapeEnum.TopAbs_EDGE).length,
      'a rim source is an edge index')
  }
  assert.notEqual(visibleRim[0].source, hiddenRim[0].source, 'the two rims are two edges')

  // The side view: two hidden silhouette lines, both from the wall's face.
  const side = hlrRows(projectShapes([holed], [0, 0, 10], [0, -1, 0], [1, 0, 0], 0,
    HLR_HIDDEN_PIECES | HLR_OUTLINE_PIECES))
  const silhouettes = side.filter((row) => row.kind === 1)
  assert.equal(silhouettes.length, 2, 'the hole wall has two silhouette lines')
  for (const row of silhouettes) {
    assert.equal(row.cls, HLR_OUTLINE, 'the silhouette is a hidden outline')
    assert.equal(row.source, wall, 'the silhouette names the cylindrical face')
    assert.equal(row.curve, 0, 'a cylinder silhouette is a line')
  }
  const xs = silhouettes.flatMap((row) => [row.params[0], row.params[2]]).sort((a, b) => a - b)
  assert.deepEqual(xs.map((x) => Number(x.toFixed(9))), [7, 7, 13, 13], 'the silhouettes sit at the hole walls')
  console.log(`hlr hole: rims as edges, 2 hidden silhouettes from face ${wall}`
    + ` (${top.ms.toFixed(1)} + ${side.ms.toFixed(1)} ms)`)
}

// A cylinder r5 h20 on Y, from the front: the side silhouettes, the cap circles
// seen edge-on, and the seam, each naming its own source.
{
  const cylinder = new oc.BRepPrimAPI_MakeCylinder_3(
    new oc.gp_Ax2_2(pnt(0, 0, 0), dir(0, 1, 0), dir(1, 0, 1)), 5, 20).Shape()
  const edges = uniqueOf(cylinder, oc.TopAbs_ShapeEnum.TopAbs_EDGE)
  assert.equal(edges.length, 3, 'the cylinder has two cap circles and a seam')
  const capEdges = edges.map((edge, i) => [i, curveKindOf(edge)])
    .filter(([, kind]) => kind === oc.GeomAbs_CurveType.GeomAbs_Circle.value).map(([i]) => i)
  const seamEdges = edges.map((edge, i) => [i, curveKindOf(edge)])
    .filter(([, kind]) => kind === oc.GeomAbs_CurveType.GeomAbs_Line.value).map(([i]) => i)
  assert.equal(capEdges.length, 2, 'two cap circles')
  assert.equal(seamEdges.length, 1, 'one seam line')
  const lateral = uniqueOf(cylinder, oc.TopAbs_ShapeEnum.TopAbs_FACE)
    .findIndex((face) => surfaceKindOf(face) === oc.GeomAbs_SurfaceType.GeomAbs_Cylinder.value)
  assert.equal(lateral, 0, 'the lateral face comes first')

  const rows = hlrRows(projectShapes([cylinder], [0, 0, 0], [0, 0, 1], [1, 0, 0], 0,
    HLR_HIDDEN_PIECES | HLR_SMOOTH_PIECES | HLR_SEWN_PIECES | HLR_OUTLINE_PIECES))
  assert.ok(rows.every((row) => (row.cls & HLR_SMOOTH) === 0), 'the cylinder has no G1 edge')
  const outlines = rows.filter((row) => row.kind === 1)
  assert.equal(outlines.length, 2, 'the lateral face has two silhouette lines')
  for (const row of outlines) {
    assert.equal(row.cls, HLR_VISIBLE | HLR_OUTLINE, 'a cylinder silhouette is a visible outline')
    assert.equal(row.source, lateral, 'the silhouette names the lateral face')
    assert.equal(row.curve, 0, 'a cylinder silhouette is a line')
    assert.ok(Math.abs(Math.abs(row.params[0]) - 5) < 1e-9, 'the silhouette is at radius 5')
    assert.ok(Math.abs(row.params[1]) < 1e-9 && Math.abs(row.params[3] - 20) < 1e-9, 'it spans the height')
  }
  const caps = rows.filter((row) => row.kind === 0 && capEdges.includes(row.source))
  assert.equal(caps.length, 6, 'each cap circle is split into visible and hidden pieces')
  for (const row of caps) {
    assert.equal(row.curve, 0, 'a cap circle seen edge-on is a line')
    assert.equal(row.cls & HLR_SHARP, HLR_SHARP, 'a cap circle is a sharp edge')
  }
  assert.equal(caps.filter(hlrVisible).length, 4, 'four visible cap pieces')
  assert.ok(Math.abs(lengthOf(caps.filter(hlrVisible)) - 20) < 1e-9, 'both caps span 10 mm each')
  assert.ok(Math.abs(lengthOf(caps.filter((row) => !hlrVisible(row))) - 20) < 1e-9, 'the far half is hidden')
  const seam = rows.filter((row) => row.cls & HLR_SEWN)
  assert.equal(seam.length, 1, 'the seam is one sewn piece')
  assert.equal(seam[0].source, seamEdges[0], 'the seam names its own edge')
  assert.equal(seam[0].cls, HLR_VISIBLE | HLR_SEWN, 'the seam is visible and sewn')
  cylinder.delete()
  console.log(`hlr cylinder: 2 outlines from face ${lateral}, caps on edges ${capEdges}, seam on ${seamEdges[0]}`
    + ` (${rows.ms.toFixed(1)} ms)`)
}

// A sphere: one outline circle, from the only face.
{
  const sphere = new oc.BRepPrimAPI_MakeSphere_1(5).Shape()
  assert.equal(uniqueOf(sphere, oc.TopAbs_ShapeEnum.TopAbs_FACE).length, 1, 'a sphere is one face')
  const rows = hlrRows(projectShapes([sphere], [0, 0, 0], [0, 0, 1], [1, 0, 0], 0, HLR_OUTLINE_PIECES))
  assert.equal(rows.length, 1, 'a sphere projects to one circle')
  const row = rows[0]
  assert.equal(row.cls, HLR_VISIBLE | HLR_OUTLINE, 'the sphere outline is a visible outline')
  assert.equal(row.kind, 1, 'the sphere outline names its face')
  assert.equal(row.source, 0, 'the sphere has one face')
  assert.equal(row.curve, 1, 'the sphere outline is a circle')
  assert.ok(Math.abs(row.params[2] - 5) < 1e-9, 'the outline radius is the sphere radius')
  assert.ok(Math.abs(row.params[0]) < 1e-9 && Math.abs(row.params[1]) < 1e-9, 'centred on the sphere')
  assert.ok(Math.abs(Math.abs(row.params[4] - row.params[3]) - 2 * Math.PI) < 1e-9, 'a full circle')
  sphere.delete()
  console.log(`hlr sphere: one outline circle from its face (${rows.ms.toFixed(1)} ms)`)
}

// Two boxes in one call: each row carries its own shape and its own edge index.
{
  const first = new oc.BRepPrimAPI_MakeBox_2(10, 10, 10).Shape()
  const second = new oc.BRepPrimAPI_MakeBox_3(pnt(20, 0, 0), 10, 10, 10).Shape()
  const rows = hlrRows(projectShapes([first, second], [0, 0, 0], [0, 0, 1], [1, 0, 0], 0, 0))
  assert.equal(rows.length, 8, 'two boxes give two squares')
  for (const shape of [0, 1]) {
    const mine = rows.filter((row) => row.shape === shape)
    assert.equal(mine.length, 4, `shape ${shape} owns four pieces`)
    assert.deepEqual(mine.map((row) => row.source).sort((a, b) => a - b), [1, 5, 9, 11],
      `shape ${shape} indexes its own edge order`)
    const xs = mine.flatMap((row) => [row.params[0], row.params[2]])
    assert.ok(xs.every((x) => (shape === 0 ? x <= 10 : x >= 20)), `shape ${shape} keeps its own coordinates`)
  }
  first.delete()
  second.delete()
  console.log(`hlr two shapes: 4 pieces each, each indexing its own edge order (${rows.ms.toFixed(1)} ms)`)
}

// The two routes agree on what is visible on a cylinder.
{
  const cylinder = new oc.BRepPrimAPI_MakeCylinder_3(
    new oc.gp_Ax2_2(pnt(0, 0, 0), dir(0, 1, 0), dir(1, 0, 1)), 5, 20).Shape()
  const flags = HLR_SMOOTH_PIECES | HLR_SEWN_PIECES | HLR_OUTLINE_PIECES
  const exact = hlrRows(projectShapes([cylinder], [0, 0, 0], [0, 0, 1], [1, 0, 0], 0, flags))
  const poly = hlrRows(projectShapes([cylinder], [0, 0, 0], [0, 0, 1], [1, 0, 0], 1, flags, 0.02))
  const exactLength = lengthOf(exact.filter(hlrVisible))
  const polyLength = lengthOf(poly.filter(hlrVisible))
  assert.ok(exactLength > 0, 'the cylinder has visible lines')
  assert.ok(Math.abs(exactLength - polyLength) <= 1e-3 * exactLength,
    `exact and polygonal visible length differ: ${exactLength} vs ${polyLength}`)
  assert.ok(poly.every((row) => row.curve === 0 || row.curve === 3), 'the polygonal route emits segments')
  cylinder.delete()
  console.log(`hlr exact vs poly: ${exactLength.toFixed(3)} vs ${polyLength.toFixed(3)} mm visible`
    + ` (exact ${exact.ms.toFixed(1)} ms, poly ${poly.ms.toFixed(1)} ms)`)
}

// The stock route, over the same data: the helper's visible and hidden lengths
// must equal what HLRBRep_HLRToShape's compounds measure, or the classification
// drifted from OCCT's own.
{
  const plate = new oc.BRepPrimAPI_MakeBox_2(20, 20, 10).Shape()
  const drill = new oc.BRepPrimAPI_MakeCylinder_3(new oc.gp_Ax2_2(pnt(10, 10, -1), dir(0, 0, 1), dir(1, 1, 0)), 3, 12)
  const progressRange = new oc.Message_ProgressRange_1()
  const holed = new oc.BRepAlgoAPI_Cut_3(plate, drill.Shape(), progressRange).Shape()
  progressRange.delete()

  const algo = new oc.HLRBRep_Algo_1()
  const projector = new oc.HLRAlgo_Projector_2(new oc.gp_Ax2_2(pnt(0, 0, 0), dir(0, 0, 1), dir(1, 0, 0)))
  algo.Projector_1(projector)
  algo.Add_2(holed, 0)
  algo.Update()
  algo.Hide_1()
  // The handle carries the reference count, so it owns the lifetime: deleting
  // the algo object as well would free it twice.
  const algoHandle = new oc.Handle_HLRBRep_Algo_2(algo)
  const toShape = new oc.HLRBRep_HLRToShape(algoHandle)

  const reference = { visible: 0, hidden: 0 }
  for (const type of [oc.HLRBRep_TypeOfResultingEdge.HLRBRep_Sharp,
    oc.HLRBRep_TypeOfResultingEdge.HLRBRep_Rg1Line,
    oc.HLRBRep_TypeOfResultingEdge.HLRBRep_RgNLine,
    oc.HLRBRep_TypeOfResultingEdge.HLRBRep_OutLine]) {
    for (const visible of [true, false]) {
      const compound = toShape.CompoundOfEdges_1(type, visible, false)
      reference[visible ? 'visible' : 'hidden'] += linearLength(compound)
      if (!compound.IsNull()) compound.delete()
    }
  }

  const rows = hlrRows(projectShapes([holed], [0, 0, 0], [0, 0, 1], [1, 0, 0], 0,
    HLR_HIDDEN_PIECES | HLR_SMOOTH_PIECES | HLR_SEWN_PIECES | HLR_OUTLINE_PIECES))
  const helper = {
    visible: lengthOf(rows.filter(hlrVisible)),
    hidden: lengthOf(rows.filter((row) => !hlrVisible(row))),
  }
  for (const side of ['visible', 'hidden']) {
    assert.ok(reference[side] > 0, `the reference has ${side} lines`)
    assert.ok(Math.abs(helper[side] - reference[side]) <= 1e-9 * reference[side],
      `helper ${side} length ${helper[side]} is the stock compound's ${reference[side]}`)
  }
  toShape.delete()
  algoHandle.delete()
  projector.delete()
  console.log(`hlr parity: helper ${helper.visible.toFixed(3)}/${helper.hidden.toFixed(3)} mm`
    + ` equals HLRBRep_HLRToShape's ${reference.visible.toFixed(3)}/${reference.hidden.toFixed(3)}`
    + ` (${rows.ms.toFixed(1)} ms)`)
}

// ─── end OversolvedHlr ───


// ─── OversolvedDefeaturing (bindings/oversolved_defeature.cpp) ───

// The derived algorithm must be BRepAlgoAPI_Defeaturing at scale 1, and a
// shorter extension must heal a narrow feature to the same solid. The part is a
// 1 x 1 mm slot running the full 80 mm length of a 80 x 40 x 10 block: its two
// walls and floor are one feature whose bounding box diagonal is about 80 mm,
// while the top halves only have to grow 0.5 mm each to close it.
{
  const faces = (shape) => {
    const out = []
    const walk = new oc.TopExp_Explorer_2(shape, oc.TopAbs_ShapeEnum.TopAbs_FACE, oc.TopAbs_ShapeEnum.TopAbs_SHAPE)
    for (; walk.More(); walk.Next()) out.push(oc.TopoDS.Face_1(walk.Current()))
    return out
  }
  const block = new oc.BRepPrimAPI_MakeBox_2(80, 40, 10)
  const slotTool = new oc.BRepPrimAPI_MakeBox_3(new oc.gp_Pnt_3(-1, 19.5, 9), 82, 1, 2)
  const slotted = new oc.BRepAlgoAPI_Cut_3(block.Shape(), slotTool.Shape(), progress).Shape()
  // The slot's faces: the floor at z = 9 and the two walls at y = 19.5, 20.5.
  const slot = faces(slotted).filter((face) => {
    const props = new oc.GProp_GProps_1()
    oc.BRepGProp.SurfaceProperties_1(face, props, false, false)
    const c = props.CentreOfMass()
    props.delete()
    return Math.abs(c.Z() - 9) < 1e-9 || Math.abs(c.Y() - 19.5) < 1e-9 || Math.abs(c.Y() - 20.5) < 1e-9
  })
  assert.equal(slot.length, 3, 'the slot has a floor and two walls')

  const run = (make, scale) => {
    const maker = make()
    maker.SetShape(slotted)
    for (const face of slot) maker.AddFaceToRemove(face)
    maker.SetToFillHistory(true)
    if (scale !== null) maker.SetExtensionScale(scale)
    const started = performance.now()
    maker.Build(progress)
    const ms = performance.now() - started
    const deleted = faces(slotted).filter((face) => maker.IsDeleted(face)).length
    const result = maker.IsDone() ? maker.Shape() : null
    return { done: maker.IsDone(), removed: slot.every((face) => maker.IsDeleted(face)), deleted, ms,
      volume: result ? volume(result) : NaN, faces: result ? faces(result).length : 0 }
  }
  const upstream = run(() => new oc.BRepAlgoAPI_Defeaturing(), null)
  const same = run(() => new oc.OversolvedDefeaturing(), null)
  const short = run(() => new oc.OversolvedDefeaturing(), 1 / 16)
  assert.ok(upstream.done && upstream.removed, 'BRepAlgoAPI_Defeaturing removes the slot')
  assert.ok(Math.abs(upstream.volume - 80 * 40 * 10) < 1e-6, `the slot fills back to the block (${upstream.volume})`)
  assert.equal(new oc.OversolvedDefeaturing().ExtensionScale(), 1, 'the default scale is upstream')
  for (const [label, r] of [['scale 1', same], ['scale 1/16', short]]) {
    assert.ok(r.done && r.removed, `OversolvedDefeaturing at ${label} removes the slot`)
    assert.ok(Math.abs(r.volume - upstream.volume) < 1e-6, `${label} volume ${r.volume} equals upstream ${upstream.volume}`)
    assert.equal(r.faces, upstream.faces, `${label} face count equals upstream`)
  }
  // The scale is the only difference at 1: the history must match upstream.
  assert.equal(same.deleted, upstream.deleted, 'scale 1 deletes what upstream deletes')
  // The short extension cannot overreach: only the picked faces die.
  assert.equal(short.deleted, slot.length, 'scale 1/16 deletes exactly the picked faces')
  // A scale far below the gap cannot close it: done, but the faces survive,
  // the same silent refusal upstream gives an impossible removal.
  const tiny = run(() => new oc.OversolvedDefeaturing(), 1e-5)
  assert.ok(!tiny.removed, 'an extension far shorter than the gap does not remove the slot')
  for (const bad of [0, -1, NaN, Infinity]) {
    assert.throws(() => new oc.OversolvedDefeaturing().SetExtensionScale(bad), `scale ${bad} is refused`)
  }
  console.log(`defeaturing: scale 1 equals BRepAlgoAPI_Defeaturing (${upstream.ms.toFixed(0)} / ${same.ms.toFixed(0)} ms,`
    + ` ${upstream.deleted} deleted); scale 1/16 heals the same solid in ${short.ms.toFixed(0)} ms deleting ${short.deleted};`
    + ' 1e-5 refuses; bad scales throw')
}

// ─── end OversolvedDefeaturing ───


// ─── embind invokers ───

// The link defers embind's per-member invoker construction to the first call
// (scripts/patch_glue.py). Check the glue carries it, and that an overloaded
// constructor and a class function work through the deferred path.
const glue = readFileSync(path.join(dist, 'occt.js'), 'utf8')
assert.ok(glue.includes('function craftInvokerFunctionNow('), 'occt.js defers embind invokers')
const invokerPnt = new oc.gp_Pnt_3(1, 2, 3)
assert.equal(invokerPnt.X(), 1, 'gp_Pnt_3 through its invoker')
invokerPnt.delete()
const invokerBox = new oc.BRepPrimAPI_MakeBox_2(1, 1, 1)
const invokerFaces = new oc.TopExp_Explorer_2(invokerBox.Shape(), oc.TopAbs_ShapeEnum.TopAbs_FACE,
  oc.TopAbs_ShapeEnum.TopAbs_SHAPE)
const invokerFace = oc.TopoDS.Face_1(invokerFaces.Current())
assert.equal(invokerFace.ShapeType(), oc.TopAbs_ShapeEnum.TopAbs_FACE, 'TopoDS.Face_1 on a face')
invokerFace.delete()
invokerFaces.delete()
invokerBox.delete()

// A timing line, not an assert: wall time of `await occt()` (instantiate plus
// embind registration), median of fresh node processes so no module cache
// hides it. The import alone is the glue's parse time, which a larger glue
// pays; both are printed.
const TIMING_RUNS = 5
const timingProbe = `
  const t0 = performance.now()
  const { default: occt } = await import(${JSON.stringify(pathToFileURL(path.join(dist, 'occt.js')).href)})
  const t1 = performance.now()
  await occt()
  console.log(JSON.stringify([t1 - t0, performance.now() - t1]))`
const median = (xs) => xs.toSorted((a, b) => a - b)[xs.length >> 1]
const timings = Array.from({ length: TIMING_RUNS }, () =>
  JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', timingProbe], { encoding: 'utf8' })))
console.log(`instantiate: ${median(timings.map(([, run]) => run)).toFixed(0)} ms median of ${TIMING_RUNS}`
  + ` (import ${median(timings.map(([load]) => load)).toFixed(0)} ms), runs `
  + timings.map(([, run]) => run.toFixed(0)).join(', '))

// ─── bound.json ───

// The consumer's contract: bound.json must describe this module exactly and be
// a hashed release file, or the consumer's fast check would vouch for a binding
// the binary lacks (or ask for a bump it does not need).
const bound = JSON.parse(readFileSync(path.join(dist, 'bound.json'), 'utf8'))
const boundProblems = checkBound(registeredSurface(oc), bound)
assert.deepEqual(boundProblems, [], `bound.json disagrees with the module:\n  ${boundProblems.join('\n  ')}`)
const manifest = JSON.parse(readFileSync(path.join(dist, 'manifest.json'), 'utf8'))
assert.equal(manifest.files['bound.json'],
  createHash('sha256').update(readFileSync(path.join(dist, 'bound.json'))).digest('hex'),
  'bound.json is a manifest file with its sha256')
for (const helper of ['OversolvedMesh', 'OversolvedFaceFacts', 'OversolvedStepCaf', 'OversolvedHlr']) {
  assert.equal(bound.classes[helper]?.source, 'manual', `${helper} is listed as a manual class`)
}
// A doctored copy naming a class the module lacks must be refused, so the
// agreement check above cannot pass vacuously.
const doctored = { ...bound, classes: { ...bound.classes, NoSuch_Class: { source: 'generated', members: [] } } }
assert.ok(checkBound(registeredSurface(oc), doctored).some((p) => p.includes('NoSuch_Class')),
  'a bound.json naming an unregistered class is refused')
console.log(`bound.json: ${Object.keys(bound.classes).length} classes, ${Object.keys(bound.enums).length} enums,`
  + ` ${bound.skipped.length} skipped members, agrees with the module`)

// ─── probe ───

// Embind registers a member whose signature names an unbound type, and only
// throws when it is called. The throw sits at the member's own argument count,
// ahead of any argument or `this` check, so each member is called at every
// count from 0 to MAX_ARGS with undefined arguments. A real binding fails with
// a different error (embind rejects undefined for a number before any C++ runs,
// and `this` is undefined for a method), an unbound one names its missing types.
// This runs last: a member taking only bools does execute, and could change
// global state the checks above rely on.
const MAX_ARGS = 12
const unbound = new Set()
const probe = (label, call) => {
  for (let n = 0; n <= MAX_ARGS; n++) {
    try {
      const result = call(Array(n).fill(undefined))
      if (result && typeof result.delete === 'function') result.delete()
    } catch (e) {
      const missing = /unbound types: (.*)$/s.exec(String(e?.message))
      if (missing) unbound.add(`${label}: ${missing[1]}`)
    }
  }
}
for (const [name, cls] of Object.entries(oc)) {
  if (typeof cls !== 'function' || !cls.prototype) continue
  probe(`new ${name}`, (args) => new cls(...args))
  for (const key of Object.getOwnPropertyNames(cls)) {
    if (typeof cls[key] === 'function' && !['length', 'name', 'prototype'].includes(key)) {
      probe(`${name}.${key}`, (args) => cls[key](...args))
    }
  }
  for (const key of Object.getOwnPropertyNames(cls.prototype)) {
    if (key !== 'constructor' && typeof cls.prototype[key] === 'function') {
      probe(`${name}#${key}`, (args) => cls.prototype[key].call(undefined, ...args))
    }
  }
}
assert.deepEqual([...unbound], [], `members that throw when called:\n  ${[...unbound].slice(0, 25).join('\n  ')}`)
console.log('bindings: no member names an unbound type')

console.log('smoke: ok')
