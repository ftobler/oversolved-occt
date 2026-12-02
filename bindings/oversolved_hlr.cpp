// Hidden-line removal for Oversolved's drawings: exact or polygonal HLR of a
// list of shapes in one view frame, returning typed arrays with one row per
// output piece and its source in the input shape.
//
// HLRBRep_HLRToShape rebuilds the 2D edges and throws the source away. The
// kernel needs it: one 3D edge yields several visible and hidden pieces, and a
// silhouette has no 3D edge at all, only the face that produced it. This walks
// the same data the stock compounds are built from, maps every piece back to
// the consumer's canonical TopExp order, and never drops a piece silently: an
// unmapped piece throws, because that is a bug in the mapping.
//
// Result, one row per piece, as parallel columns:
//   segClass      bits: 1 visible, 2 sharp, 4 smooth, 8 sewn, 16 outline
//   segShape      ordinal of the input shape in `shapes`
//   segSourceKind 0 edge, 1 face (an outline)
//   segSource     index in TopExp::MapShapes(shape, EDGE or FACE), 0-based
//   segCurve      0 line (x0, y0, x1, y1)
//                 1 circle (cx, cy, r, a0, a1)
//                 2 ellipse (cx, cy, a, b, rot, t0, t1)
//                 3 polyline (n, x0, y0, ...)
//   segParamStart offset of the row in `params`, rows + 1 entries
//   params        the rows' numbers, view plane millimetres
//
// `flags` selects what besides the sharp edges is emitted: bit 0 hidden pieces,
// bit 1 smooth (Rg1) edges, bit 2 sewn (RgN) edges, bit 3 outlines.
//
// An arc is described without its conic's own frame: `rot` is the view angle of
// the ellipse's major axis and (t0, t1) are eccentric angles in that frame, so
//   P(t) = c + a cos t (cos rot, sin rot) + b sin t (-sin rot, cos rot).
// The start is anchored at the piece's own 2D endpoint and the sweep comes from
// the curve's parameter difference, so a conic reversed by the projection (a
// face seen from behind) still reproduces the same arc.
#include <emscripten/bind.h>
#include <emscripten/val.h>

#include <BRepMesh_IncrementalMesh.hxx>
#include <BRep_Tool.hxx>
#include <GeomAbs_CurveType.hxx>
#include <HLRAlgo_EdgeIterator.hxx>
#include <HLRAlgo_EdgeStatus.hxx>
#include <HLRAlgo_Projector.hxx>
#include <HLRBRep_Algo.hxx>
#include <HLRBRep_Curve.hxx>
#include <HLRBRep_Data.hxx>
#include <HLRBRep_EdgeData.hxx>
#include <HLRBRep_PolyAlgo.hxx>
#include <HLRBRep_ShapeBounds.hxx>
#include <HLRTopoBRep_Data.hxx>
#include <HLRTopoBRep_OutLiner.hxx>
#include <NCollection_DataMap.hxx>
#include <NCollection_IndexedMap.hxx>
#include <NCollection_List.hxx>
#include <Poly_MeshPurpose.hxx>
#include <Poly_Triangulation.hxx>
#include <Standard_ProgramError.hxx>
#include <TopExp.hxx>
#include <TopExp_Explorer.hxx>
#include <TopLoc_Location.hxx>
#include <TopTools_ShapeMapHasher.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Edge.hxx>
#include <TopoDS_Face.hxx>
#include <TopoDS_Shape.hxx>
#include <gp_Ax2.hxx>
#include <gp_Ax22d.hxx>
#include <gp_Circ2d.hxx>
#include <gp_Dir.hxx>
#include <gp_Elips2d.hxx>
#include <gp_Lin2d.hxx>
#include <gp_Pnt.hxx>
#include <gp_Pnt2d.hxx>
#include <gp_Trsf.hxx>
#include <gp_Vec.hxx>
#include <gp_XYZ.hxx>

#include <chrono>
#include <cmath>
#include <cstdint>
#include <map>
#include <memory>
#include <string>
#include <tuple>
#include <vector>

using emscripten::val;

namespace
{

// The `flags` bits.
enum ProjFlag
{
  FLAG_HIDDEN  = 1,
  FLAG_SMOOTH  = 2,
  FLAG_SEWN    = 4,
  FLAG_OUTLINE = 8
};

// The `segClass` bits. Sharp edges are always emitted, so their bit doubles as
// "this row is a plain edge".
enum SegBit
{
  SEG_VISIBLE = 1,
  SEG_SHARP   = 2,
  SEG_SMOOTH  = 4,
  SEG_SEWN    = 8,
  SEG_OUTLINE = 16
};

enum CurveKind
{
  CURVE_LINE     = 0,
  CURVE_CIRCLE   = 1,
  CURVE_ELLIPSE  = 2,
  CURVE_POLYLINE = 3
};

enum SourceKind
{
  SOURCE_EDGE = 0,
  SOURCE_FACE = 1
};

using ShapeMap = NCollection_IndexedMap<TopoDS_Shape, TopTools_ShapeMapHasher>;
using PieceMap = NCollection_DataMap<TopoDS_Shape, int, TopTools_ShapeMapHasher>;

// A fresh JS array holding a copy of the data: a view straight into the wasm
// heap would dangle once the vector dies or the memory grows.
template <typename T>
val jsCopy(const char* theArrayType, const std::vector<T>& theData)
{
  return val::global(theArrayType).new_(emscripten::typed_memory_view(theData.size(), theData.data()));
}

struct Output
{
  std::vector<uint8_t> segClass;
  std::vector<int> segShape;
  std::vector<uint8_t> segSourceKind;
  std::vector<int> segSource;
  std::vector<uint8_t> segCurve;
  std::vector<int> segParamStart;
  std::vector<double> params;

  void add(uint8_t theClass, int theShape, uint8_t theSourceKind, int theSource, uint8_t theCurve,
           const std::vector<double>& theParams)
  {
    segClass.push_back(theClass);
    segShape.push_back(theShape);
    segSourceKind.push_back(theSourceKind);
    segSource.push_back(theSource);
    segCurve.push_back(theCurve);
    segParamStart.push_back(static_cast<int>(params.size()));
    params.insert(params.end(), theParams.begin(), theParams.end());
  }

  val result(double theMs) const
  {
    std::vector<int> aStart(segParamStart);
    aStart.push_back(static_cast<int>(params.size()));
    val aResult = val::object();
    aResult.set("segClass", jsCopy("Uint8Array", segClass));
    aResult.set("segShape", jsCopy("Int32Array", segShape));
    aResult.set("segSourceKind", jsCopy("Uint8Array", segSourceKind));
    aResult.set("segSource", jsCopy("Int32Array", segSource));
    aResult.set("segCurve", jsCopy("Uint8Array", segCurve));
    aResult.set("segParamStart", jsCopy("Int32Array", aStart));
    aResult.set("params", jsCopy("Float64Array", params));
    aResult.set("ms", theMs);
    return aResult;
  }
};

// Whether a 2D conic's own parameter runs counter-clockwise in the view plane;
// a face seen from behind projects a reversed conic.
bool isDirect(const gp_Ax22d& theAxes)
{
  return theAxes.XDirection().Crossed(theAxes.YDirection()) >= 0.0;
}

gp_Pnt2d point2d(const HLRBRep_Curve& theCurve, double theParam)
{
  gp_Pnt2d aPoint;
  theCurve.D0(theParam, aPoint);
  return aPoint;
}

double angleOf(const gp_Pnt2d& thePoint, const gp_Pnt2d& theCentre)
{
  return std::atan2(thePoint.Y() - theCentre.Y(), thePoint.X() - theCentre.X());
}

// A conic's own parameter runs one way or the other in the view plane: the
// projection reverses it for a face seen from behind. The sweep keeps that
// sign while the start angle is anchored at the real endpoint.
double signedSweep(const HLRBRep_Curve& theCurve, double theStart, double theEnd, bool isDirect)
{
  const double aSweep = theCurve.Parameter2d(theEnd) - theCurve.Parameter2d(theStart);
  return isDirect ? aSweep : -aSweep;
}

// The eccentric angle of a point on an ellipse whose direct frame is (u, v)
// with u at angle `theRotation`, v its counter-clockwise quarter turn.
double eccentricAngle(const gp_Pnt2d& thePoint, const gp_Pnt2d& theCentre, double theRotation,
                      double theA, double theB)
{
  const double aCos = std::cos(theRotation);
  const double aSin = std::sin(theRotation);
  const double dx   = thePoint.X() - theCentre.X();
  const double dy   = thePoint.Y() - theCentre.Y();
  const double aU   = dx * aCos + dy * aSin;
  const double aV   = -dx * aSin + dy * aCos;
  return std::atan2(aV / theB, aU / theA);
}

// Samples the projected curve between two 3D parameters until the chord stays
// within the tolerance. Other curve types are rare (a BSpline silhouette, a
// hyperbola), so a simple recursive midpoint test is enough and has a hard
// depth cap.
void samplePolyline(const HLRBRep_Curve& theCurve, double theStart, double theEnd, double theTol,
                    std::vector<double>& thePoints)
{
  struct Span
  {
    double start;
    double end;
    int    depth;
  };
  const int    THE_MAX_DEPTH = 10;
  std::vector<Span> aStack;
  aStack.push_back({theStart, theEnd, 0});
  const gp_Pnt2d aFirst = point2d(theCurve, theStart);
  thePoints.push_back(aFirst.X());
  thePoints.push_back(aFirst.Y());
  while (!aStack.empty())
  {
    const Span aSpan = aStack.back();
    aStack.pop_back();
    const gp_Pnt2d aA   = point2d(theCurve, aSpan.start);
    const gp_Pnt2d aB   = point2d(theCurve, aSpan.end);
    const gp_Pnt2d aMid = point2d(theCurve, (aSpan.start + aSpan.end) / 2);
    const double   dx   = aB.X() - aA.X();
    const double   dy   = aB.Y() - aA.Y();
    const double   aLen = std::sqrt(dx * dx + dy * dy);
    const double   aDev =
      aLen > 0 ? std::abs((aMid.X() - aA.X()) * dy - (aMid.Y() - aA.Y()) * dx) / aLen
               : aMid.Distance(aA);
    if (aDev <= theTol || aSpan.depth >= THE_MAX_DEPTH)
    {
      thePoints.push_back(aB.X());
      thePoints.push_back(aB.Y());
      continue;
    }
    const double aMiddle = (aSpan.start + aSpan.end) / 2;
    aStack.push_back({aMiddle, aSpan.end, aSpan.depth + 1});
    aStack.push_back({aSpan.start, aMiddle, aSpan.depth + 1});
  }
}

// One interval of one data edge, as the projected curve describes it. False
// when the piece has no extent in the view plane and would draw as a dot.
bool emitPiece(const HLRBRep_Curve& theCurve, double theStart, double theEnd, double theChordTol,
               uint8_t& theKind, std::vector<double>& theParams)
{
  theParams.clear();
  switch (theCurve.GetType())
  {
    case GeomAbs_Line: {
      const gp_Lin2d aLine = theCurve.Line();
      const double   aS0   = theCurve.Parameter2d(theStart);
      const double   aS1   = theCurve.Parameter2d(theEnd);
      const gp_XY    aLoc  = aLine.Location().XY();
      const gp_XY    aDir  = aLine.Direction().XY();
      const double   x0    = aLoc.X() + aDir.X() * aS0;
      const double   y0    = aLoc.Y() + aDir.Y() * aS0;
      const double   x1    = aLoc.X() + aDir.X() * aS1;
      const double   y1    = aLoc.Y() + aDir.Y() * aS1;
      if (std::hypot(x1 - x0, y1 - y0) <= 1e-12)
      {
        return false;
      }
      theKind = CURVE_LINE;
      theParams = {x0, y0, x1, y1};
      return true;
    }
    case GeomAbs_Circle: {
      const gp_Circ2d aCircle = theCurve.Circle();
      const double    aRadius = aCircle.Radius();
      if (!(aRadius > 0))
      {
        return false;
      }
      const gp_Pnt2d aCentre = aCircle.Location();
      const gp_Pnt2d aFirst  = point2d(theCurve, theStart);
      const double   aStart  = angleOf(aFirst, aCentre);
      const double   aSweep  = signedSweep(theCurve, theStart, theEnd, isDirect(aCircle.Position()));
      theKind                = CURVE_CIRCLE;
      theParams              = {aCentre.X(), aCentre.Y(), aRadius, aStart, aStart + aSweep};
      return true;
    }
    case GeomAbs_Ellipse: {
      const gp_Elips2d aEllipse = theCurve.Ellipse();
      const double     aMajor   = aEllipse.MajorRadius();
      const double     aMinor   = aEllipse.MinorRadius();
      if (!(aMajor > 0) || !(aMinor > 0))
      {
        return false;
      }
      const gp_Pnt2d aCentre = aEllipse.Location();
      const double   aRot    = std::atan2(aEllipse.Axis().XDirection().Y(),
                                          aEllipse.Axis().XDirection().X());
      const gp_Pnt2d aFirst  = point2d(theCurve, theStart);
      const double   aStart  = eccentricAngle(aFirst, aCentre, aRot, aMajor, aMinor);
      const double   aSweep  = signedSweep(theCurve, theStart, theEnd, isDirect(aEllipse.Axis()));
      theKind                = CURVE_ELLIPSE;
      theParams = {aCentre.X(), aCentre.Y(), aMajor, aMinor, aRot, aStart, aStart + aSweep};
      return true;
    }
    default: {
      std::vector<double> aPoints;
      samplePolyline(theCurve, theStart, theEnd, theChordTol, aPoints);
      // Two points is a straight piece: a circle seen edge-on projects to one,
      // and the consumer should not have to read a two-point polyline.
      if (aPoints.size() == 4)
      {
        theKind   = CURVE_LINE;
        theParams = aPoints;
        return std::hypot(theParams[2] - theParams[0], theParams[3] - theParams[1]) > 1e-12;
      }
      if (aPoints.size() < 4)  // fewer than two points
      {
        return false;
      }
      bool hasExtent = false;
      for (std::size_t i = 2; i < aPoints.size() && !hasExtent; i += 2)
      {
        hasExtent = std::hypot(aPoints[i] - aPoints[0], aPoints[i + 1] - aPoints[1]) > 1e-12;
      }
      if (!hasExtent)
      {
        return false;
      }
      theKind = CURVE_POLYLINE;
      theParams.push_back(static_cast<double>(aPoints.size() / 2));
      theParams.insert(theParams.end(), aPoints.begin(), aPoints.end());
      return true;
    }
  }
}

// The kind of an edge from its own data, before the outline test: a real edge
// is sharp, smooth (G1) or sewn (G2) whatever faces also claim it.
uint8_t edgeKind(const HLRBRep_EdgeData& theEdge)
{
  if (theEdge.RgNLine())
  {
    return SEG_SEWN;
  }
  if (theEdge.Rg1Line())
  {
    return SEG_SMOOTH;
  }
  return SEG_SHARP;
}

bool includes(uint8_t theKind, int theFlags)
{
  switch (theKind)
  {
    case SEG_SMOOTH:
      return (theFlags & FLAG_SMOOTH) != 0;
    case SEG_SEWN:
      return (theFlags & FLAG_SEWN) != 0;
    case SEG_OUTLINE:
      return (theFlags & FLAG_OUTLINE) != 0;
    default:
      return true;  // sharp
  }
}

void failUnmapped(const char* theWhat, int theShape, int theIndex)
{
  throw Standard_ProgramError(
    ("OversolvedHlr: " + std::string(theWhat) + " " + std::to_string(theIndex) + " of shape "
     + std::to_string(theShape) + " maps to no input edge or face")
      .c_str());
}

// ─── the exact route ───

// Maps every piece the outliner made back to the original. Three maps, built
// once per input shape: the split pieces of an original edge (the outliner
// replaces every edge an outline touches), the internal outlines and the
// outlines on a restriction, both keyed by the face that produced them.
struct ReverseMaps
{
  ShapeMap edges;
  ShapeMap faces;
  PieceMap splitToEdge;   // a split piece -> its original edge, 1-based
  PieceMap intlToFace;    // an internal outline piece -> its face, 1-based
  PieceMap outlToFace;    // an outline piece on a restriction -> its face, 1-based
};

void addOutlinePieces(const HLRTopoBRep_Data& theTopo, const NCollection_List<TopoDS_Shape>& theList,
                      int theFace, PieceMap& theTarget)
{
  for (NCollection_List<TopoDS_Shape>::Iterator anIt(theList); anIt.More(); anIt.Next())
  {
    const TopoDS_Edge anEdge = TopoDS::Edge(anIt.Value());
    // An outline edge can itself be split where another outline crosses it.
    if (theTopo.EdgeHasSplE(anEdge))
    {
      const NCollection_List<TopoDS_Shape>& aPieces = theTopo.EdgeSplE(anEdge);
      for (NCollection_List<TopoDS_Shape>::Iterator aPiece(aPieces); aPiece.More(); aPiece.Next())
      {
        if (!theTarget.IsBound(aPiece.Value()))
        {
          theTarget.Bind(aPiece.Value(), theFace);
        }
      }
    }
    else if (!theTarget.IsBound(anEdge))
    {
      theTarget.Bind(anEdge, theFace);
    }
  }
}

ReverseMaps reverseMaps(const TopoDS_Shape& theShape, const HLRTopoBRep_Data& theTopo)
{
  ReverseMaps aMaps;
  TopExp::MapShapes(theShape, TopAbs_EDGE, aMaps.edges);
  TopExp::MapShapes(theShape, TopAbs_FACE, aMaps.faces);
  for (int anEdge = 1; anEdge <= aMaps.edges.Extent(); anEdge++)
  {
    const TopoDS_Edge anOriginal = TopoDS::Edge(aMaps.edges(anEdge));
    if (!theTopo.EdgeHasSplE(anOriginal))
    {
      continue;
    }
    const NCollection_List<TopoDS_Shape>& aPieces = theTopo.EdgeSplE(anOriginal);
    for (NCollection_List<TopoDS_Shape>::Iterator aPiece(aPieces); aPiece.More(); aPiece.Next())
    {
      if (!aMaps.splitToEdge.IsBound(aPiece.Value()))
      {
        aMaps.splitToEdge.Bind(aPiece.Value(), anEdge);
      }
    }
  }
  for (int aFace = 1; aFace <= aMaps.faces.Extent(); aFace++)
  {
    const TopoDS_Face aFaceShape = TopoDS::Face(aMaps.faces(aFace));
    if (theTopo.FaceHasIntL(aFaceShape))
    {
      addOutlinePieces(theTopo, theTopo.FaceIntL(aFaceShape), aFace, aMaps.intlToFace);
    }
    if (theTopo.FaceHasOutL(aFaceShape))
    {
      addOutlinePieces(theTopo, theTopo.FaceOutL(aFaceShape), aFace, aMaps.outlToFace);
    }
  }
  return aMaps;
}

void projectExactShape(const TopoDS_Shape& theShape, int theShapeIndex, HLRBRep_ShapeBounds& theBounds,
                       HLRBRep_Data& theData, int theFlags, double theChordTol, Output& theOut)
{
  int v1 = 0, v2 = 0, e1 = 0, e2 = 0, f1 = 0, f2 = 0;
  theBounds.Bounds(v1, v2, e1, e2, f1, f2);

  const occ::handle<HLRTopoBRep_OutLiner> anOutliner = theBounds.Shape();
  const ReverseMaps aMaps = reverseMaps(theShape, anOutliner->DataStructure());

  for (int anIndex = e1; anIndex <= e2; anIndex++)
  {
    HLRBRep_EdgeData& anEdge = theData.EDataArray().ChangeValue(anIndex);
    // A vertical edge projects to a point; the stock compounds skip it too.
    if (anEdge.Vertical())
    {
      continue;
    }
    const TopoDS_Shape aDataEdge = theData.EdgeMap().FindKey(anIndex);
    if (BRep_Tool::Degenerated(TopoDS::Edge(aDataEdge)))
    {
      continue;
    }

    // Identity, in the consumer's order. An untouched edge and a split piece
    // keep the edge they came from; a silhouette has no 3D edge, only the face
    // that produced it. An outline on a restriction is still a real edge, so
    // the edge test comes first and the face maps are the fallback.
    uint8_t aSourceKind = SOURCE_EDGE;
    int     aSource     = aMaps.edges.FindIndex(aDataEdge);
    if (aSource == 0 && aMaps.splitToEdge.IsBound(aDataEdge))
    {
      aSource = aMaps.splitToEdge.Find(aDataEdge);
    }
    if (aSource == 0)
    {
      aSourceKind = SOURCE_FACE;
      if (aMaps.intlToFace.IsBound(aDataEdge))
      {
        aSource = aMaps.intlToFace.Find(aDataEdge);
      }
      else if (aMaps.outlToFace.IsBound(aDataEdge))
      {
        aSource = aMaps.outlToFace.Find(aDataEdge);
      }
      else
      {
        failUnmapped("edge", theShapeIndex, anIndex);
      }
    }

    const uint8_t aKind = aSourceKind == SOURCE_FACE ? SEG_OUTLINE : edgeKind(anEdge);
    if (!includes(aKind, theFlags))
    {
      continue;
    }

    const HLRBRep_Curve& aCurve = anEdge.Geometry();
    uint8_t              aCurveKind = CURVE_LINE;
    std::vector<double>  aParams;

    HLRAlgo_EdgeIterator anIntervals;
    for (anIntervals.InitVisible(anEdge.Status()); anIntervals.MoreVisible();
         anIntervals.NextVisible())
    {
      double aStart = 0, aEnd = 0;
      float  aTolStart = 0, aTolEnd = 0;
      anIntervals.Visible(aStart, aTolStart, aEnd, aTolEnd);
      if (emitPiece(aCurve, aStart, aEnd, theChordTol, aCurveKind, aParams))
      {
        theOut.add(static_cast<uint8_t>(aKind | SEG_VISIBLE), theShapeIndex, aSourceKind, aSource - 1,
                   aCurveKind, aParams);
      }
    }
    if ((theFlags & FLAG_HIDDEN) == 0)
    {
      continue;
    }
    for (anIntervals.InitHidden(anEdge.Status()); anIntervals.MoreHidden(); anIntervals.NextHidden())
    {
      double aStart = 0, aEnd = 0;
      float  aTolStart = 0, aTolEnd = 0;
      anIntervals.Hidden(aStart, aTolStart, aEnd, aTolEnd);
      if (emitPiece(aCurve, aStart, aEnd, theChordTol, aCurveKind, aParams))
      {
        theOut.add(aKind, theShapeIndex, aSourceKind, aSource - 1, aCurveKind, aParams);
      }
    }
  }
}

void projectExact(const std::vector<TopoDS_Shape>& theShapes, const HLRAlgo_Projector& theProjector,
                  int theFlags, double theChordTol, Output& theOut)
{
  occ::handle<HLRBRep_Algo> anAlgo = new HLRBRep_Algo();
  anAlgo->Projector(theProjector);
  for (const TopoDS_Shape& aShape : theShapes)
  {
    anAlgo->Add(aShape, 0);  // no iso lines: the consumer never draws them
  }
  anAlgo->Update();
  anAlgo->Hide();

  const occ::handle<HLRBRep_Data> aData = anAlgo->DataStructure();
  if (aData.IsNull())
  {
    return;
  }
  // The 2D curve reads go through the data structure's own projector, which
  // the stock compounds put back in its unscaled state for the walk.
  aData->Projector().Scaled(true);
  for (int aShape = 1; aShape <= anAlgo->NbShapes(); aShape++)
  {
    projectExactShape(theShapes[static_cast<std::size_t>(aShape) - 1], aShape - 1,
                      anAlgo->ShapeBounds(aShape), *aData, theFlags, theChordTol, theOut);
  }
  aData->Projector().Scaled(false);
}

// ─── the polygonal route ───

bool needsMesh(const TopoDS_Shape& theShape)
{
  for (TopExp_Explorer anExp(theShape, TopAbs_FACE); anExp.More(); anExp.Next())
  {
    TopLoc_Location aLoc;
    if (BRep_Tool::Triangulation(TopoDS::Face(anExp.Current()), aLoc, Poly_MeshPurpose_NONE).IsNull())
    {
      return true;
    }
  }
  return false;
}

struct PolyRow
{
  uint8_t cls;
  int     shape;
  uint8_t sourceKind;
  int     source;
  std::vector<double> xy;
};

void projectPoly(const std::vector<TopoDS_Shape>& theShapes, const HLRAlgo_Projector& theProjector,
                 int theFlags, double theChordTol, double theAngularDeflection, Output& theOut)
{
  occ::handle<HLRBRep_PolyAlgo> anAlgo = new HLRBRep_PolyAlgo();
  anAlgo->Projector(theProjector);
  for (const TopoDS_Shape& aShape : theShapes)
  {
    if (needsMesh(aShape))
    {
      // Relative deflection, as the kernel meshes: the tolerance is a fraction
      // of the edge length, so a part modelled in metres still tessellates.
      const double aDeflection = theChordTol > 0 ? theChordTol : 1e-2;
      const double anAngle     = theAngularDeflection > 0 ? theAngularDeflection : 0.5;
      BRepMesh_IncrementalMesh aMesher(aShape, aDeflection, true, anAngle, false);
      if (!aMesher.IsDone())
      {
        throw Standard_ProgramError("OversolvedHlr: the polygonal route could not mesh a shape");
      }
    }
    anAlgo->Load(aShape);
  }
  anAlgo->Update();

  std::vector<std::unique_ptr<ShapeMap>> anEdges;
  std::vector<std::unique_ptr<ShapeMap>> aFaces;
  for (const TopoDS_Shape& aShape : theShapes)
  {
    auto anEdgeMap = std::make_unique<ShapeMap>();
    auto aFaceMap  = std::make_unique<ShapeMap>();
    TopExp::MapShapes(aShape, TopAbs_EDGE, *anEdgeMap);
    TopExp::MapShapes(aShape, TopAbs_FACE, *aFaceMap);
    anEdges.push_back(std::move(anEdgeMap));
    aFaces.push_back(std::move(aFaceMap));
  }

  const gp_Trsf& aTrsf = theProjector.Transformation();

  // A polygonal piece is one triangulation segment. Consecutive segments of the
  // same source and class become one polyline row, so a tessellated circle does
  // not arrive as a hundred rows; a lone segment stays a line.
  std::vector<PolyRow>                 aRows;
  std::map<std::tuple<int, uint8_t, int, uint8_t>, std::size_t> anOpen;

  HLRAlgo_EdgeStatus   aStatus;
  HLRAlgo_EdgeIterator anIntervals;

  for (anAlgo->InitHide(); anAlgo->MoreHide(); anAlgo->NextHide())
  {
    TopoDS_Shape aPiece;
    bool         aReg1 = false, aRegN = false, aRestrictionOutl = false, anIntl = false;
    // The class flags come back per segment. `aRestrictionOutl` is read for
    // symmetry with the exact route and decides nothing: an outline on a
    // restriction is a real edge there too, so the edge identity wins.
    const HLRAlgo_BiPoint::PointsT& aPoints =
      anAlgo->Hide(aStatus, aPiece, aReg1, aRegN, aRestrictionOutl, anIntl);

    // The polygonal route keeps the input edges whole, so one index map per
    // shape is all the reverse mapping there is; an internal outline is filed
    // under the face that produced it.
    int aShapeIndex = -1;
    int aSource     = 0;
    const uint8_t aSourceKind = anIntl ? SOURCE_FACE : SOURCE_EDGE;
    for (std::size_t s = 0; s < theShapes.size() && aSource == 0; s++)
    {
      const ShapeMap& aMap = aSourceKind == SOURCE_FACE ? *aFaces[s] : *anEdges[s];
      aSource            = aMap.FindIndex(aPiece);
      if (aSource != 0)
      {
        aShapeIndex = static_cast<int>(s);
      }
    }
    if (aSource == 0)
    {
      failUnmapped(aSourceKind == SOURCE_FACE ? "face" : "edge", aShapeIndex, -1);
    }

    uint8_t aKind = SEG_SHARP;
    if (aSourceKind == SOURCE_FACE)
    {
      aKind = SEG_OUTLINE;
    }
    else if (aRegN)
    {
      aKind = SEG_SEWN;
    }
    else if (aReg1)
    {
      aKind = SEG_SMOOTH;
    }
    if (!includes(aKind, theFlags))
    {
      continue;
    }

    gp_XYZ aP1 = aPoints.Pnt1;
    gp_XYZ aP2 = aPoints.Pnt2;
    aTrsf.Transforms(aP1);
    aTrsf.Transforms(aP2);
    const double dx = aP2.X() - aP1.X();
    const double dy = aP2.Y() - aP1.Y();
    if (std::hypot(dx, dy) <= 1e-10)
    {
      continue;
    }

    const auto addPiece = [&](bool isVisible, double aStart, double anEnd) {
      const double x0 = aP1.X() + dx * aStart;
      const double y0 = aP1.Y() + dy * aStart;
      const double x1 = aP1.X() + dx * anEnd;
      const double y1 = aP1.Y() + dy * anEnd;
      if (std::hypot(x1 - x0, y1 - y0) <= 1e-12)
      {
        return;
      }
      const uint8_t aClass = static_cast<uint8_t>(aKind | (isVisible ? SEG_VISIBLE : 0));
      const auto    aKey = std::make_tuple(aShapeIndex, aSourceKind, aSource - 1, aClass);
      auto          anIt = anOpen.find(aKey);
      if (anIt != anOpen.end())
      {
        std::vector<double>& aRow = aRows[anIt->second].xy;
        if (std::hypot(aRow[aRow.size() - 2] - x0, aRow[aRow.size() - 1] - y0) <= 1e-9)
        {
          aRow.push_back(x1);
          aRow.push_back(y1);
          return;
        }
      }
      PolyRow aRow{aClass, aShapeIndex, aSourceKind, aSource - 1, {x0, y0, x1, y1}};
      aRows.push_back(std::move(aRow));
      anOpen[aKey] = aRows.size() - 1;
    };

    for (anIntervals.InitVisible(aStatus); anIntervals.MoreVisible(); anIntervals.NextVisible())
    {
      double aStart = 0, anEnd = 0;
      float  aTolStart = 0, aTolEnd = 0;
      anIntervals.Visible(aStart, aTolStart, anEnd, aTolEnd);
      addPiece(true, aStart, anEnd);
    }
    if ((theFlags & FLAG_HIDDEN) == 0)
    {
      continue;
    }
    for (anIntervals.InitHidden(aStatus); anIntervals.MoreHidden(); anIntervals.NextHidden())
    {
      double aStart = 0, anEnd = 0;
      float  aTolStart = 0, aTolEnd = 0;
      anIntervals.Hidden(aStart, aTolStart, anEnd, aTolEnd);
      addPiece(false, aStart, anEnd);
    }
  }

  for (const PolyRow& aRow : aRows)
  {
    if (aRow.xy.size() == 4)
    {
      theOut.add(aRow.cls, aRow.shape, aRow.sourceKind, aRow.source, CURVE_LINE, aRow.xy);
    }
    else
    {
      std::vector<double> aParams;
      aParams.push_back(static_cast<double>(aRow.xy.size() / 2));
      aParams.insert(aParams.end(), aRow.xy.begin(), aRow.xy.end());
      theOut.add(aRow.cls, aRow.shape, aRow.sourceKind, aRow.source, CURVE_POLYLINE, aParams);
    }
  }
}

struct OversolvedHlr
{
  // One frame, one list of shapes, exact (algo 0) or polygonal (algo 1).
  static val Project(const NCollection_List<TopoDS_Shape>& theShapes, const gp_Pnt& theOrigin,
                     const gp_Dir& theToViewer, const gp_Dir& theXDir, int theAlgo, int theFlags,
                     double theChordTol, double theAngularDeflection)
  {
    const auto aStarted = std::chrono::steady_clock::now();
    std::vector<TopoDS_Shape> aShapes;
    for (NCollection_List<TopoDS_Shape>::Iterator anIt(theShapes); anIt.More(); anIt.Next())
    {
      aShapes.push_back(anIt.Value());
    }

    // gp_Ax2(origin, toViewer, xDir): view x is xDir, view y is toViewer x xDir.
    const HLRAlgo_Projector aProjector(gp_Ax2(theOrigin, theToViewer, theXDir));
    // The sampling tolerance has no other floor; a zero would refine every
    // curved piece to the depth cap without adding a visible point.
    const double aChordTol = theChordTol > 0 ? theChordTol : 1e-3;
    Output       anOut;
    if (theAlgo == 0)
    {
      projectExact(aShapes, aProjector, theFlags, aChordTol, anOut);
    }
    else if (theAlgo == 1)
    {
      projectPoly(aShapes, aProjector, theFlags, aChordTol, theAngularDeflection, anOut);
    }
    else
    {
      throw Standard_ProgramError("OversolvedHlr: algo is 0 (exact) or 1 (polygonal)");
    }
    const double aMs =
      std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - aStarted).count();
    return anOut.result(aMs);
  }
};

}  // namespace

EMSCRIPTEN_BINDINGS(oversolved_hlr)
{
  using namespace emscripten;
  class_<OversolvedHlr>("OversolvedHlr").class_function("Project", &OversolvedHlr::Project);
}
