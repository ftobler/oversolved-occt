// OversolvedDefeaturing: BRepAlgoAPI_Defeaturing with a settable extension of
// the faces adjacent to each removed feature.
//
// Upstream extends every adjacent face by the diagonal of the feature's
// bounding box. A long, narrow feature (a ledge ring) gets an extension tens of
// times the gap it closes, and every later intersection runs on the oversized
// surfaces: the case that motivated this took 15 s at the upstream length and
// 0.6 s at a twentieth of it, with the same solid. The oversized walls also
// split faces far from the feature, and the final unify merges them back
// without a Modified link, so the history reports untouched faces as deleted.
//
// The algorithm is OversolvedRemoveFeatures, a renamed copy of
// BOPAlgo_RemoveFeatures that scripts/derive_remove_features.py generates
// from the pinned source at link time (see that script for the edits and the
// drift check). This file is the API wrapper only: the same members as
// BRepAlgoAPI_Defeaturing, in the same order, plus SetExtensionScale.
//
//   const d = new oc.OversolvedDefeaturing()
//   d.SetShape(shape)
//   d.AddFaceToRemove(face)
//   d.SetToFillHistory(true)
//   d.SetExtensionScale(1 / 16)   // length = scale x feature bbox diagonal
//   d.Build(new oc.Message_ProgressRange_1())
//
// A scale of 1 (the default) is the upstream algorithm. A scale too small to
// close a gap fails the way upstream fails an impossible removal: Build is done
// and the face is simply not IsDeleted.
#include <emscripten/bind.h>

#include <cmath>

#include <BRepAlgoAPI_Algo.hxx>
#include <Message_ProgressRange.hxx>
#include <NCollection_List.hxx>
#include <Standard_ConstructionError.hxx>
#include <TopoDS_Shape.hxx>

#include "oversolved_remove_features.hxx"

namespace
{

class OversolvedDefeaturing : public BRepAlgoAPI_Algo
{
public:
  DEFINE_STANDARD_ALLOC

  OversolvedDefeaturing() = default;

  void SetShape(const TopoDS_Shape& theShape) { myInputShape = theShape; }

  const TopoDS_Shape& InputShape() const { return myInputShape; }

  void AddFaceToRemove(const TopoDS_Shape& theFace) { myFacesToRemove.Append(theFace); }

  void AddFacesToRemove(const NCollection_List<TopoDS_Shape>& theFaces)
  {
    for (NCollection_List<TopoDS_Shape>::Iterator it(theFaces); it.More(); it.Next())
    {
      myFacesToRemove.Append(it.Value());
    }
  }

  const NCollection_List<TopoDS_Shape>& FacesToRemove() const { return myFacesToRemove; }

  // A non-positive or non-finite scale would extend nothing or everything; it
  // is a caller bug, so it throws instead of silently falling back.
  void SetExtensionScale(const double theScale)
  {
    if (!std::isfinite(theScale) || theScale <= 0.0)
    {
      throw Standard_ConstructionError("OversolvedDefeaturing: the extension scale must be positive");
    }
    myExtScale = theScale;
  }

  double ExtensionScale() const { return myExtScale; }

  // BRepAlgoAPI_Defeaturing::Build, with the scale handed to the algorithm.
  void Build(const Message_ProgressRange& theRange = Message_ProgressRange()) override
  {
    NotDone();
    Clear();
    myFeatureRemovalTool.SetShape(myInputShape);
    myFeatureRemovalTool.AddFacesToRemove(myFacesToRemove);
    myFeatureRemovalTool.SetToFillHistory(myFillHistory);
    myFeatureRemovalTool.SetRunParallel(myRunParallel);
    myFeatureRemovalTool.SetExtensionScale(myExtScale);
    myFeatureRemovalTool.Perform(theRange);
    GetReport()->Merge(myFeatureRemovalTool.GetReport());
    if (HasErrors())
    {
      return;
    }
    Done();
    myShape = myFeatureRemovalTool.Shape();
  }

  void SetToFillHistory(const bool theFlag) { myFillHistory = theFlag; }

  bool HasHistory() const { return myFillHistory; }

  const NCollection_List<TopoDS_Shape>& Modified(const TopoDS_Shape& theS) override
  {
    return myFeatureRemovalTool.Modified(theS);
  }

  const NCollection_List<TopoDS_Shape>& Generated(const TopoDS_Shape& theS) override
  {
    return myFeatureRemovalTool.Generated(theS);
  }

  bool IsDeleted(const TopoDS_Shape& theS) override { return myFeatureRemovalTool.IsDeleted(theS); }

  bool HasModified() const { return myFeatureRemovalTool.HasModified(); }

  bool HasGenerated() const { return myFeatureRemovalTool.HasGenerated(); }

  bool HasDeleted() const { return myFeatureRemovalTool.HasDeleted(); }

protected:
  void Clear() override
  {
    BRepAlgoAPI_Algo::Clear();
    myFeatureRemovalTool.Clear();
  }

private:
  TopoDS_Shape                             myInputShape;
  NCollection_List<TopoDS_Shape>           myFacesToRemove;
  bool                                     myFillHistory = true;  // upstream's default
  double                                   myExtScale    = 1.0;
  oversolved_rf::OversolvedRemoveFeatures myFeatureRemovalTool;
};

}  // namespace

EMSCRIPTEN_BINDINGS(oversolved_defeature)
{
  using namespace emscripten;
  using Self = OversolvedDefeaturing;
  using List = NCollection_List<TopoDS_Shape>;
  class_<Self, base<BRepBuilderAPI_MakeShape>>("OversolvedDefeaturing")
    .constructor(optional_override([]() { return new Self(); }), allow_raw_pointers())
    .function("SetShape", optional_override([](Self& self, const TopoDS_Shape& s) { self.SetShape(s); }))
    .function("InputShape", optional_override([](const Self& self) -> const TopoDS_Shape& { return self.InputShape(); }))
    .function("AddFaceToRemove", optional_override([](Self& self, const TopoDS_Shape& f) { self.AddFaceToRemove(f); }))
    .function("AddFacesToRemove", optional_override([](Self& self, const List& fs) { self.AddFacesToRemove(fs); }))
    .function("FacesToRemove", optional_override([](const Self& self) -> const List& { return self.FacesToRemove(); }))
    .function("SetExtensionScale", optional_override([](Self& self, double scale) { self.SetExtensionScale(scale); }))
    .function("ExtensionScale", optional_override([](const Self& self) { return self.ExtensionScale(); }))
    .function("Build", optional_override([](Self& self, const Message_ProgressRange& r) { self.Build(r); }))
    .function("SetToFillHistory", optional_override([](Self& self, bool flag) { self.SetToFillHistory(flag); }))
    .function("HasHistory", optional_override([](const Self& self) { return self.HasHistory(); }))
    .function("Modified", optional_override([](Self& self, const TopoDS_Shape& s) -> const List& { return self.Modified(s); }))
    .function("Generated", optional_override([](Self& self, const TopoDS_Shape& s) -> const List& { return self.Generated(s); }))
    .function("IsDeleted", optional_override([](Self& self, const TopoDS_Shape& s) { return self.IsDeleted(s); }))
    .function("HasModified", optional_override([](const Self& self) { return self.HasModified(); }))
    .function("HasGenerated", optional_override([](const Self& self) { return self.HasGenerated(); }))
    .function("HasDeleted", optional_override([](const Self& self) { return self.HasDeleted(); }));
}
