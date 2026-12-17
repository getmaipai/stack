// PERCEPT-16: finds body keypoints in one picture with Apple's Vision framework.
// The JPEG arrives on stdin and the answer goes back as JSON on stdout, so no
// picture is ever written to disk. Joints are fractions of the picture with the
// origin at the TOP left (Vision's origin is bottom left, converted here).
//
// Output shape:
//   { "width": 640, "height": 480, "people": [{ "keypoints": { "left_shoulder": { "x": 0.4, "y": 0.2, "confidence": 0.9 }, ... } }] }
import Foundation
import Vision
import AppKit

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("pose: \(message)\n".utf8))
    exit(1)
}

let data = (try? FileHandle.standardInput.readToEnd()) ?? Data()
guard !data.isEmpty else {
    fail("no picture arrived on stdin. Send one complete JPEG picture.")
}

guard let nsImage = NSImage(data: data),
      let tiff = nsImage.tiffRepresentation,
      let bitmap = NSBitmapImageRep(data: tiff),
      let cgImage = bitmap.cgImage else {
    fail("could not decode the picture. Send a complete JPEG picture.")
}

let request = VNDetectHumanBodyPoseRequest()

// A bare Foundation._GenericObjCError with code 0 usually means the process
// has no main run loop yet, so spin up a minimal application context up front.
_ = NSApplication.shared

// A picture may arrive rotated (a person lying down is often photographed on
// their side). Try the natural orientation first, then the turned ones, and
// keep the first pass that finds a body.
let attempts: [(String, CGImagePropertyOrientation)] = [("up", .up), ("right", .right), ("down", .down), ("left", .left)]
var observations: [VNHumanBodyPoseObservation] = []
var usedOrientation: CGImagePropertyOrientation = .up
var lastError: NSError?
for (name, orient) in attempts {
    var performed = false
    do {
        let handler = VNImageRequestHandler(cgImage: cgImage, orientation: orient, options: [:])
        try handler.perform([request])
        performed = true
    } catch {
        lastError = error as NSError
        FileHandle.standardError.write(Data("pose: attempt \(name) failed: \(lastError!.localizedDescription) (domain \(lastError!.domain), code \(lastError!.code))\n".utf8))
    }
    guard performed else { continue }
    let found = request.results ?? []
    FileHandle.standardError.write(Data("pose: orientation \(name) found \(found.count) people\n".utf8))
    if !found.isEmpty {
        observations = found
        usedOrientation = orient
        break
    }
}
guard lastError == nil || !observations.isEmpty else {
    fail("Vision failed on this picture: \(lastError?.localizedDescription ?? "unknown"). Try another picture; if it keeps failing, check that Vision is available on this macOS version.")
}

struct Joint: Encodable {
    let x: Double
    let y: Double
    let confidence: Double
}
struct Person: Encodable {
    let keypoints: [String: Joint]
}
struct Answer: Encodable {
    let width: Int
    let height: Int
    let people: [Person]
}

let jointNames: [(VNHumanBodyPoseObservation.JointName, String)] = [
    (.nose, "nose"),
    (.neck, "neck"),
    (.leftShoulder, "left_shoulder"),
    (.rightShoulder, "right_shoulder"),
    (.leftElbow, "left_elbow"),
    (.rightElbow, "right_elbow"),
    (.leftWrist, "left_wrist"),
    (.rightWrist, "right_wrist"),
    (.leftHip, "left_hip"),
    (.rightHip, "right_hip"),
    (.leftKnee, "left_knee"),
    (.rightKnee, "right_knee"),
    (.leftAnkle, "left_ankle"),
    (.rightAnkle, "right_ankle"),
]

var people: [Person] = []
for observation in request.results ?? [] {
    var keypoints: [String: Joint] = [:]
    for (joint, name) in jointNames {
        guard let point = try? observation.recognizedPoint(joint) else { continue }
        // Vision's origin is bottom left; report points with the origin at the top left.
        let u = min(max(Double(point.location.x), 0), 1)
        let v = min(max(1 - Double(point.location.y), 0), 1)
        // A pass on a turned picture answers in the turned frame. Put the point back where it is in the picture that was sent,
        // or a lying person would read as standing.
        let x: Double
        let y: Double
        switch usedOrientation {
        case .right: (x, y) = (v, 1 - u)
        case .left: (x, y) = (1 - v, u)
        case .down: (x, y) = (1 - u, 1 - v)
        default: (x, y) = (u, v)
        }
        keypoints[name] = Joint(x: x, y: y, confidence: Double(point.confidence))
    }
    people.append(Person(keypoints: keypoints))
}

let answer = Answer(width: cgImage.width, height: cgImage.height, people: people)
do {
    let encoder = JSONEncoder()
    let payload = try encoder.encode(answer)
    FileHandle.standardOutput.write(payload)
    FileHandle.standardOutput.write(Data("\n".utf8))
} catch {
    fail("could not build the answer: \(error.localizedDescription). Try again.")
}
