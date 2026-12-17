// PERCEPT-11: reads the text in one picture with Apple's Vision framework.
// The JPEG arrives on stdin and the answer goes back as JSON on stdout, so no
// picture is ever written to disk. Boxes are fractions of the picture with the
// origin at the TOP left (Vision's origin is bottom left, converted here).
//
// Output shape:
//   { "lines": [{ "text": "...", "box": [left, top, right, bottom], "confidence": 0.9 }], "language": "es" }
import Foundation
import Vision
import AppKit
import NaturalLanguage

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("read_text: \(message)\n".utf8))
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

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true
request.automaticallyDetectsLanguage = true
request.recognitionLanguages = ["en-US", "es-ES", "pt-BR"]

// A bare Foundation._GenericObjCError with code 0 usually means the process
// has no main run loop yet, so spin up a minimal application context up front.
_ = NSApplication.shared

var performed = false
var lastError: NSError?
for attempt in 0..<3 {
    do {
        let handler: VNImageRequestHandler
        switch attempt {
        case 0: handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
        case 1: handler = VNImageRequestHandler(data: data, options: [:])
        default: handler = VNImageRequestHandler(cgImage: cgImage, orientation: .up, options: [:])
        }
        try handler.perform([request])
        performed = true
        break
    } catch {
        lastError = error as NSError
        FileHandle.standardError.write(Data("read_text: attempt \(attempt) failed: \(lastError!.localizedDescription) (domain \(lastError!.domain), code \(lastError!.code))\n".utf8))
    }
}
guard performed else {
    fail("Vision failed on this picture: \(lastError?.localizedDescription ?? "unknown"). Try another picture; if it keeps failing, check that Vision is available on this macOS version.")
}

struct Line: Encodable {
    let text: String
    let box: [Double]
    let confidence: Double
}
struct Answer: Encodable {
    let lines: [Line]
    let language: String
}

var lines: [Line] = []
for observation in request.results ?? [] {
    guard let candidate = observation.topCandidates(1).first else { continue }
    let rect = observation.boundingBox
    // Vision's origin is bottom left; report boxes with the origin at the top left.
    let left = min(max(rect.minX, 0), 1)
    let right = min(max(rect.maxX, 0), 1)
    let top = min(max(1 - rect.maxY, 0), 1)
    let bottom = min(max(1 - rect.minY, 0), 1)
    lines.append(Line(text: candidate.string, box: [left, top, right, bottom], confidence: Double(candidate.confidence)))
}

let joined = lines.map(\.text).joined(separator: "\n")
let trimmed = joined.trimmingCharacters(in: .whitespacesAndNewlines)
var language = "und"
if !trimmed.isEmpty {
    let recognizer = NLLanguageRecognizer()
    recognizer.processString(trimmed)
    let supported: [NLLanguage: String] = [.english: "en", .spanish: "es", .portuguese: "pt-BR"]
    var best: String?
    var bestScore = 0.0
    for (hypothesis, score) in recognizer.languageHypotheses(withMaximum: 10) {
        guard let tag = supported[hypothesis], score > bestScore else { continue }
        best = tag
        bestScore = score
    }
    // Unsure when nothing of the three wins clearly.
    if let best, bestScore >= 0.3 { language = best }
}

let answer = Answer(lines: lines, language: language)
do {
    let encoder = JSONEncoder()
    let payload = try encoder.encode(answer)
    FileHandle.standardOutput.write(payload)
    FileHandle.standardOutput.write(Data("\n".utf8))
} catch {
    fail("could not build the answer: \(error.localizedDescription). Try again.")
}