// facelandmarks <in> (FACE-LM-01): Apple Vision face landmarks (VNDetectFaceLandmarksRequest) for the largest face in a picture.
// Prints one JSON line: {"found":true,"x":..,"y":..,"w":..,"h":..,"left_eye":{"x":..,"y":..},"right_eye":{..},"mouth":{..},"confidence":..}
// (all as fractions of the picture, origin top-left; left_eye is the eye that sits further left in the picture) or {"found":false}.
// It only finds where the face is. It asks for no age, identity, gender or recognition, and it writes nothing.
import Foundation
import Vision
import ImageIO
let a = CommandLine.arguments
guard a.count >= 2 else { exit(2) }
guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: a[1]) as CFURL, nil), let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else { exit(3) }
let req = VNDetectFaceLandmarksRequest()
do { try VNImageRequestHandler(cgImage: cg, options: [:]).perform([req]) } catch { exit(4) }
let faces = (req.results ?? []).sorted { $0.boundingBox.width * $0.boundingBox.height > $1.boundingBox.width * $1.boundingBox.height }
guard let face = faces.first, let lm = face.landmarks else { print("{\"found\":false}"); exit(0) }
let box = face.boundingBox  // normalised, origin bottom-left
// A landmark region's points are normalised to the face box; the centre of a region is the mean of its points.
func centre(_ region: VNFaceLandmarkRegion2D?) -> (Double, Double)? {
    guard let r = region, r.pointCount > 0 else { return nil }
    var sx = 0.0, sy = 0.0
    for p in r.normalizedPoints { sx += Double(p.x); sy += Double(p.y) }
    let n = Double(r.pointCount)
    return (Double(box.origin.x) + (sx / n) * Double(box.width), 1.0 - (Double(box.origin.y) + (sy / n) * Double(box.height)))
}
let eyeA = centre(lm.leftEye), eyeB = centre(lm.rightEye), mouth = centre(lm.outerLips) ?? centre(lm.innerLips)
guard let ea = eyeA, let eb = eyeB, let m = mouth else { print("{\"found\":false}"); exit(0) }
let (le, re) = ea.0 <= eb.0 ? (ea, eb) : (eb, ea)
func r(_ v: Double) -> Double { (min(max(v, 0), 1) * 10000).rounded() / 10000 }
let top = 1.0 - Double(box.origin.y + box.height)
print("{\"found\":true,\"x\":\(r(Double(box.origin.x))),\"y\":\(r(top)),\"w\":\(r(Double(box.width))),\"h\":\(r(Double(box.height))),\"left_eye\":{\"x\":\(r(le.0)),\"y\":\(r(le.1))},\"right_eye\":{\"x\":\(r(re.0)),\"y\":\(r(re.1))},\"mouth\":{\"x\":\(r(m.0)),\"y\":\(r(m.1))},\"confidence\":\(r(Double(face.confidence)))}")
