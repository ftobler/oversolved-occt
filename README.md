# oversolved-occt

[Open CASCADE Technology](https://github.com/Open-Cascade-SAS/OCCT) compiled to
a single WebAssembly module with JavaScript bindings, built for
[Oversolved](https://github.com/ftobler/oversolved). The repo holds no OCCT
source: it pins one upstream release, and its own sources are a symbol list, a
binding generator and the build recipe.

## Source of truth

The OCCT source is **the source archive of an upstream GitHub release**, named
in [`occt.pin.json`](occt.pin.json):

| field     | meaning                                                              |
|-----------|----------------------------------------------------------------------|
| `release` | the upstream release page, the human-readable source of truth        |
| `tag`     | its git tag                                                          |
| `commit`  | the commit that tag points at; the archive must have been built from it |
| `archive` | the tag's source archive (`archive/refs/tags/<tag>.tar.gz`)          |
| `sha256`  | the digest of the archive's uncompressed tar; a mismatch fails the fetch |
| `root`    | the directory the archive unpacks to                                 |

The tar is hashed, not the `.tar.gz`, because GitHub does not promise
byte-stable compression. A fetch also reads the commit id GitHub writes into
the archive and compares it with `commit`. Only the source archive is used: the
binaries attached to the upstream release are Windows builds and play no part
here.

## Build

Needs `git`, `python3` (3.12 or newer), `cmake`, `ninja`, `node` and
[`just`](https://github.com/casey/just). Everything else (the pinned emsdk, the
source, the build trees) lands in `tmp/`. A bare `just` lists the recipes.

```bash
just build   # toolchain, fetch, occt, bindings, link -> tmp/dist
just smoke   # load tmp/dist in node and exercise it
just clean   # drop tmp/
```

`just occt` is the long step, tens of minutes even on a fast many-core machine.
A change to the bindings only needs `just bindings link smoke`. The build
covers the FoundationClasses, ModelingData and ModelingAlgorithms modules plus
the STEP and STL toolkits and what they depend on. The STEP toolkit depends on
the OCAF and XCAF document toolkits (`TKLCAF`, `TKCAF`, `TKCDF`, `TKXCAF`,
`TKVCAF`) and through them on the viewer's core (`TKV3d`, `TKService`), so those
are built too, without OpenGL, FreeType or Tk. Draw and the rest of the viewer
are left out.

`tmp/dist` then holds:

- `occt.js`: an ES module whose default export instantiates the module (`await occt()`)
- `occt.wasm`
- `LICENSE_LGPL_21.txt`, `OCCT_LGPL_EXCEPTION.txt`: OCCT's license, copied from the source archive
- `bound.json`: what the module binds, the consumer's contract (see [bound.json](#boundjson))
- `manifest.json`: the pin, the `emcc` version that built it, this repo's build commit and the sha256 of each file

`just smoke` runs a boolean, a fillet over two fused cylinders, a STEP round
trip through the in-memory filesystem with the transfer map's per-face ids, a
coloured STEP round trip through `OversolvedStepCaf`, the bulk readers against
their per-call equivalents with a timing line for each way of reading a mesh,
hidden line removal against the stock compounds and against the geometry each
case is built from, `OversolvedDefeaturing` against `BRepAlgoAPI_Defeaturing`,
and a C++ exception crossing into JS. It also calls every
registered member with no arguments: a member whose signature names an unbound
type throws "unbound types" at that call, before any argument check, so the test
fails by name instead of leaving the problem for the first caller.

### Stack

The link sets `-sSTACK_SIZE=5MB`. Emscripten's default is 64 KB, which deep
modeling calls overflow: a fillet over two fused cylinders overruns it, and a
wasm stack overflow traps as "memory access out of bounds" rather than raising
something the caller can catch. The stack comes out of the module's initial
memory; `ALLOW_MEMORY_GROWTH` covers the heap beyond it. The link exports the
stack bounds, and `just smoke` reads the size back, so removing the flag fails
the test instead of failing the consumer's fillet.

### Exceptions

C++ exceptions are WebAssembly-native (`-fwasm-exceptions`). A throw reaches JS
as a `WebAssembly.Exception`; `oc.getExceptionMessage(e)` returns
`[type, what()]` and `oc.decrementExceptionRefcount(e)` frees it. OCCT's own
range and null checks stay compiled in (see `occt_checks` in the justfile), so
an out-of-range index throws `Standard_OutOfRange` rather than reading garbage.

### Embind invokers

Embind builds a JS invoker for every bound member and constructor with
`new Function` while the module instantiates, and most are never called. After
the link, [`scripts/patch_glue.py`](scripts/patch_glue.py) rewrites the glue's
`craftInvokerFunction` to return a stub that builds the real invoker on its
first call and keeps it, so argument checks, return values and destructors are
still embind's own. That takes `await occt()` from about 210 ms to about 120 ms
(median of 5 fresh node processes on the r2 binding set), for one more
indirection per call. The patch
runs before the manifest hashes `occt.js`, and fails the link when the function
it rewrites is not there exactly once, so an emsdk bump cannot drop it silently;
`just smoke` checks the glue carries it and prints the instantiate time.
`-sEMBIND_AOT`, which emits the invokers at link time instead, saved about half
as much and made `occt.js` half again as large.

## Bindings

[`bindings/classes.txt`](bindings/classes.txt) lists the OCCT classes and enums
Oversolved uses. [`scripts/bindgen.py`](scripts/bindgen.py) reads each one from
clang's JSON AST (dumped by the same `em++` that compiles the result) and emits
embind for its public members and its public ancestors. The naming follows
opencascade.js, which the Oversolved kernel was first written against:

- one public constructor binds on the class itself, `new oc.BRepAlgoAPI_Defeaturing()`
- several public constructors become one class each, `new oc.gp_Pnt_3(x, y, z)`
- an overloaded method `M` is bound as `M_1`, `M_2`, ...
- `N` is the 1-based position among the public, non-deleted declarations of
  that name in header order, deprecated ones included; a member that is not
  bound leaves a gap, never a shift
- static-only namespaces (OCCT 8 turned `TopoDS` and others into namespaces)
  bind as class functions, numbered like any overload: `oc.TopoDS.Edge_1(shape)`.
  Embind has no reference returns, so a non-const overload hands back a copy
- OCCT has no default arguments in embind: pass every argument, for example
  `BRep_Tool.Triangulation(face, loc, 0)`
- `Handle_X` binds `opencascade::handle<X>`, built empty (`_1`) or from a
  pointer (`_2`), and is registered for every class a bound member takes or
  returns a handle to

A member whose signature names a type that is not bound would register but
throw when called, so the generator skips it instead. That covers a class
missing from `classes.txt`, a handle to one, a nested type, primitive
out-parameters, streams and rvalues. Deprecated members are skipped too. Every
skip is listed with its reason at the end of the generated
`tmp/build/bindings.cpp`, followed by the unbound types ranked by how many
members need them: add a class to `classes.txt` to bind its members.

`bindings/skip.txt` drops further members by JS name, one per line, with an
optional `# reason`: `Class::Method_N` for a method, `Class_N` for constructor
N of a class that has several, `Class` for a class's only constructor. A line
that matches nothing is an error. Template instantiations (the NCollection
containers, `BRepLProp_SLProps`) are bound by hand in
[`bindings/manual.cpp`](bindings/manual.cpp), and
[`bindings/manual.txt`](bindings/manual.txt) lists the spellings it covers so
the generator counts them as bound.

A few members cannot come from the AST at all: OCCT 7.8 dropped
`TopoDS_Shape::HashCode` in favour of `std::hash`, and 8.0 still has no such
member. The STEP transfer map and its model are handed back as their base
classes, so the JS base type lacks the subclass members the kernel reads
(`TransferBRep_BinderOfShape::Result`, `StepData_StepModel::IdentLabel`).
Embind allows one registration per class, so those are implemented in
`manual.cpp` and declared in [`bindings/manual.h`](bindings/manual.h);
`MANUAL_MEMBERS` in `scripts/bindgen.py` registers each on the generated class.
`HashCode` keeps the 7.7 contract: a value in `[1, upperBound]` computed from
the TShape and the location.

### bound.json

`just link` writes `tmp/dist/bound.json` with
[`scripts/bound.mjs`](scripts/bound.mjs), after the glue patch and before the
manifest, so it is a hashed release file like `occt.js`. It is read from the
instantiated module, so it covers the generated bindings and the hand-written
blocks alike:

```json
{
 "classes": { "gp_Pnt": { "source": "generated", "members": ["Distance", "..."] },
              "OversolvedMesh": { "source": "manual", "members": ["MeshShape", "..."] } },
 "enums": { "TopAbs_ShapeEnum": ["TopAbs_COMPOUND", "..."] },
 "skipped": [ { "member": "Class::Method_2", "reason": "unbound Foo" } ],
 "unbound_ranked": [ { "type": "Foo", "members": 7 } ]
}
```

`members` are a class's own static and prototype members; inherited ones are
listed on the base. A constructor overload class (`gp_Pnt_3`) is its own entry.
`skipped` and `unbound_ranked` are `bindgen.py`'s record (also the comment
block at the end of `bindings.cpp`), written as `tmp/build/bindgen.json`; the
link fails when that record names a class or member the module does not
register. `just smoke` re-reads the module and fails when `bound.json`
disagrees with it, lists a skipped member as bound, or is missing from the
manifest.

Oversolved checks the OCCT symbols its kernel uses against the pinned
release's `bound.json` in a plain unit test, so a class this build does not
bind fails there by name, before any WASM suite runs.

### Capability bump

A class Oversolved needs that the release does not bind:

1. On a branch here, add it to `bindings/classes.txt` (or write a helper in
   `bindings/oversolved_*.cpp` with a smoke case). `just bindings link smoke`
   is enough unless a new toolkit is needed.
2. Read `skipped` / `unbound_ranked` in `tmp/dist/bound.json`: a wanted member
   that is still skipped names the type to list next.
3. Merge to `main` and tag `occt-<version>-r<n+1>`. Oversolved then repins
   (`node scripts/occProvision.mjs repin <tag>`).

### Bulk readers

Reading a mesh through the per-call API costs several embind crossings per
node and per triangle. [`bindings/oversolved_mesh.cpp`](bindings/oversolved_mesh.cpp)
adds two classes of static functions (the `Oversolved` prefix marks them as
this repo's, not OCCT API) that do the same reads in one call and return plain
JS objects of typed arrays. Every array is a JS-owned copy, never a view into
the wasm heap, so it stays valid after the call and across memory growth. Each
value equals what the per-call reads give, bit for bit; `just smoke` compares
the two.

- `oc.OversolvedMesh.MeshShape(shape, linear, relative, angular)` runs
  `BRepMesh_IncrementalMesh` once over the whole shape (not in parallel) and
  returns `IsDone()`.
- `oc.OversolvedMesh.FaceTriangulation(face)` reads an already meshed face:
  `{ nodes: Float64Array, triangles: Int32Array }`, or `null` when the face has
  no triangulation (`BRep_Tool::Triangulation` with `Poly_MeshPurpose_NONE`).
  `nodes` holds x, y, z per node, each `Node(i)` moved by the face location's
  transformation. `triangles` holds three 0-based node indices per
  `Triangle(i)`, written `a, b, c`, or `a, c, b` when the face is `REVERSED`.
- `oc.OversolvedMesh.ShapeTriangulation(shape)` returns `{ faceCount, nodes,
  triangles, nodeStart, triStart }` (`null` for a null shape): every face in
  `TopExp_Explorer(shape, TopAbs_FACE)` order, each block built as
  `FaceTriangulation` builds it and concatenated. Triangle indices stay local
  to their face. `nodeStart` and `triStart` are `Int32Array`s of `faceCount + 1`
  prefix offsets, counted in nodes and triangles, not array slots. A face with
  no triangulation is an empty block.
- `oc.OversolvedFaceFacts.Read(shape)` returns `{ faceCount, facts }`, one row
  of `oc.OversolvedFaceFacts.Stride()` doubles per face in explorer order. NaN
  marks a slot that does not apply. The adaptor is `BRepAdaptor_Surface(face,
  true)` and (u, v) is the midpoint of its parameter range.

| slot  | value              | definition |
|-------|--------------------|------------|
| 0     | surface type       | `GetType()` as the `GeomAbs_SurfaceType` integer |
| 1-3   | centroid           | `BRepGProp::SurfaceProperties(face, props, false, false)`, then `CentreOfMass()` |
| 4     | area               | the same props' `Mass()` |
| 5-7   | normal             | `BRepLProp_SLProps(adaptor, u, v, 1, 1e-9).Normal()`, negated on a `REVERSED` face; NaN when `IsNormalDefined()` is false |
| 8     | reversed           | 1 or 0 |
| 9-11  | frame axis         | cylinder, cone, torus: `Axis().Direction()`; sphere: 0, 0, 1 |
| 12-14 | frame origin       | cylinder, cone, torus, sphere: `Position().Location()` |
| 15    | radius             | cylinder and sphere `Radius()`, cone `RefRadius()`, torus `MajorRadius()` |
| 16    | cone semi angle    | `abs(SemiAngle())` |
| 17    | torus minor radius | `MinorRadius()` |
| 18-20 | cylinder dv axis   | `D1(u, v, p, du, dv)`, dv divided by `sqrt(x*x + y*y + z*z)`; NaN when that length is below 1e-12 |

### OversolvedHlr

Hidden line removal with a source identity per output piece, in
[`bindings/oversolved_hlr.cpp`](bindings/oversolved_hlr.cpp).
`HLRBRep_HLRToShape` rebuilds the 2D edges and drops which input edge or face
each came from; one 3D edge yields several visible and hidden pieces, and a
silhouette has no 3D edge at all, only the face that produced it.

```js
const shapes = new oc.TopTools_ListOfShape_1()
shapes.Append_1(part)
const r = oc.OversolvedHlr.Project(
  shapes,
  new oc.gp_Pnt_3(0, 0, 0),   // frame origin
  new oc.gp_Dir_5(0, 0, 1),   // toViewer: the viewer sits on this side
  new oc.gp_Dir_5(1, 0, 0),   // view x
  0,                          // 0 exact, 1 polygonal
  1 | 8,                      // flags: hidden pieces and outlines
  0.1,                        // chord tolerance for sampled curves
  0.5)                        // polygonal only: the BRepMesh angle
```

The frame is `gp_Ax2(origin, toViewer, xDir)`: view x is `xDir` and view y is
`toViewer x xDir`, and every number is in that plane in model units.

| column | meaning |
|---|---|
| `segClass` | bits: 1 visible, 2 sharp, 4 smooth (G1), 8 sewn (G2), 16 outline |
| `segShape` | ordinal of the input shape in the list |
| `segSourceKind` | 0 edge, 1 face (an outline) |
| `segSource` | 0-based index in `TopExp::MapShapes(shape, EDGE)` or `FACE` |
| `segCurve` | 0 line, 1 circle, 2 ellipse, 3 polyline |
| `segParamStart` | offset of the row in `params`, one entry per row plus a final one |

Per `segCurve`, `params` holds: line `x0, y0, x1, y1`; circle `cx, cy, r, a0,
a1`; ellipse `cx, cy, a, b, rot, t0, t1` with `P(t) = c + a cos t (cos rot, sin
rot) + b sin t (-sin rot, cos rot)`; polyline `n, x0, y0, ...`. Angles are
counter-clockwise radians in view coordinates. `ms` is the call's wall time.

Flags select what besides the sharp edges is emitted: bit 0 hidden pieces, bit
1 smooth, bit 2 sewn, bit 3 outlines. A source index is the consumer's own
canonical order, never HLR iteration order: an untouched edge, or a piece the
outliner split off one, names the edge; a silhouette names its face; and a
piece that maps to neither throws instead of disappearing.

The exact route re-walks the `HLRBRep_Data` the stock compounds read; the
polygonal route uses `HLRBRep_PolyAlgo` (meshing a shape that has no
triangulation) and joins consecutive segments of one source into a polyline.
`just smoke` holds both routes to measured counts and lengths, the two routes
to each other, and the exact one to `HLRBRep_HLRToShape`'s compounds, whose
classes are bound for that check.

### OversolvedStepCaf

STEP part colours and names come through one hand-written class in
[`bindings/oversolved_caf.cpp`](bindings/oversolved_caf.cpp) rather than the
XCAF classes, whose members trade in labels, attribute handles and GUIDs:

```js
const r = new oc.OversolvedStepCaf()
r.ReadFile(path)    // IFSelect_ReturnStatus, as STEPCAFControl_Reader::ReadFile
r.Transfer()        // boolean; reads into a document the object owns
r.OneShape()        // TopoDS_Shape
r.Model()           // Handle_Interface_InterfaceModel
r.WS()              // Handle_XSControl_WorkSession
r.Colors(shape)     // { faceColor: Int32Array, solidColor: Int32Array }
r.Names(shape)      // string[]
r.delete()
```

`OneShape`, `Model` and `WS` are the inner `STEPControl_Reader`'s after the CAF
transfer, so the transfer map is walked exactly as with the plain reader. The
reader reads colours and names only (no layers, properties, GD&T, materials or
views) and scales to millimetre like the plain reader. `just smoke` proves that
the face -> `#N` labels read through `OversolvedStepCaf` equal the plain
`STEPControl_Reader`'s, face for face in explorer order, along with the volume.

`Colors(shape)` takes `OneShape()` or a sub-shape of it and returns, per face in
`TopExp_Explorer` order, its effective colour, and per solid likewise. A colour
is `0xRRGGBB` in sRGB (`Quantity_Color::Values` with `Quantity_TOC_sRGB`, each
channel rounded from 0..1 to 0..255), or -1 for none; `Red()`/`Green()`/`Blue()`
are linear since OCCT 7.5 and would read a file's `#808080` as about `#373737`.
Styles come from `XCAFPrs::CollectStyleSettings`, OCCT's own resolution
including instance and SHUO overrides. On a label the surface colour wins, then
the generic one, then the curve colour. A face or solid without a colour of its
own takes the nearest one above it: its shell's, its solid's, its part's, the
instance's, the assembly's.

`Names(shape)` returns per solid in explorer order the name of its product
(else of the nearest named owner), as OCCT decodes it, in UTF-8, or `""`.
`OversolvedStepCaf.WriteColoredForTest` exists for `just smoke` and is not part
of the API.

### OversolvedDefeaturing

`BRepAlgoAPI_Defeaturing` with a settable extension of the faces adjacent to
each removed feature, in
[`bindings/oversolved_defeature.cpp`](bindings/oversolved_defeature.cpp). It has
the same members as `BRepAlgoAPI_Defeaturing` plus one setter:

```js
const d = new oc.OversolvedDefeaturing()
d.SetShape(shape)
d.AddFaceToRemove(face)
d.SetToFillHistory(true)
d.SetExtensionScale(1 / 16)   // adjacent faces grow by scale x the feature's bbox diagonal
d.Build(new oc.Message_ProgressRange_1())
```

Upstream extends every adjacent face by the diagonal of the feature's bounding
box. That is far more than a long, narrow feature needs. Take a 1 mm ledge ring
around an 82 x 58 mm part: the extension is 100 mm to close a 1 mm gap. Every
later intersection then runs on the oversized surfaces, and on a chamfered
part that took 15 s at scale 1 and 0.6 s at 1/16, with the same solid. The
oversized walls also cut faces far from the feature, and the final unify merges
them back without a `Modified` link, so upstream's history reports untouched
faces as deleted. The shorter extension reports exactly the removed faces.

Scale 1 is the default and is the upstream algorithm (`just smoke` compares the
two, history included). A scale too small to close the gap fails the way
upstream fails an impossible removal: `IsDone()` is true and the face is not
`IsDeleted`. So a caller can try short scales first and fall back to 1. A
scale that is not positive and finite throws.

The algorithm is `OversolvedRemoveFeatures`, a renamed copy of
`BOPAlgo_RemoveFeatures` in namespace `oversolved_rf`.
[`scripts/derive_remove_features.py`](scripts/derive_remove_features.py)
generates it at link time from the pinned archive into `tmp/build/derived/`;
the repo holds no copy. The script lists every edit it makes: the setter, the
field that carries the scale into the per-feature step, the one changed line
(`anExtLength = scale * diagonal`), and the rename. It pins the two upstream
files by sha256, so a re-pin that changes them fails the link until the
derivation is reviewed against the new source. `BOPAlgo_RemoveFeatures` and
`BRepAlgoAPI_Defeaturing` stay in the library unchanged.

## Release

CI builds and smoke-tests every push to `main` or `dev` and every pull request.
Only `main` releases. A tag `occt-<occt version>-r<n>`, for example
`occt-8.0.1-r1`, publishes everything in `tmp/dist` as a GitHub release of that
name. Before building anything, the tag run checks that the tagged commit is on
`main` and that the version in the tag is the pinned one, and fails fast
otherwise. `n` counts builds of the same OCCT version: bump it for a binding or
flag change, and reset it to 1 on a re-pin.

The OCCT build is cached, keyed on the pin and every flag of the `occt` recipe,
and saved as soon as it succeeds, so a failure further on keeps it. A change to
the bindings or the link step reuses it.

## Re-pinning (chore)

```bash
just repin V8.0.2   # rewrite occt.pin.json from the upstream tag
just clean build smoke
```

Commit the new pin, then tag `occt-8.0.2-r1`. A new OCCT version can move
overload numbers and drop classes, so the consumer re-checks its binding
surface against the new release before switching to it.

## License

OCCT is licensed under the LGPL 2.1 with the Open CASCADE exception. This repo's
own scripts are under the same terms as Oversolved.
