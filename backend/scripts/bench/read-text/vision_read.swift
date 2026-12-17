// Reads one picture with Apple Vision (VNRecognizeTextRequest) at accurate
// level and prints the recognized lines, one per line.
//
// Usage: vision_read <image_path> [bcp47_language]
// Example: vision_read /tmp/img.png en-US
//
// Compile once into the scratch folder, not the repo:
//   swiftc -O backend/scripts/bench/read-text/vision_read.swift \
//     -o ~/scratch/maipai-weights/percept-read-text/vision_read

import Foundation
import Vision
import AppKit

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("vision_read: \(message)\n".utf8))
    exit(1)
}

let args = CommandLine.arguments
guard args.count >= 2 else {
    fail("usage: vision_read <image_path> [language]. Pass the picture path first; language is an optional BCP 47 tag like en-US, es-ES or pt-BR.")
}

let imagePath = args[1]
let language = args.count >= 3 ? args[2] : "en-US"

guard let image = NSImage(contentsOfFile: imagePath),
      let tiff = image.tiffRepresentation,
      let bitmap = NSBitmapImageRep(data: tiff),
      let cgImage = bitmap.cgImage else {
    fail("could not load image at \(imagePath). Check the path exists and the file is a readable PNG or JPEG.")
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true
request.recognitionLanguages = [language]

let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
do {
    try handler.perform([request])
} catch {
    // A bare Foundation._GenericObjCError with code 0 usually means the
    // process has no main run loop / NSApplication context yet. Spin up a
    // minimal application context and retry once.
    let app = NSApplication.shared
    _ = app
    do {
        try handler.perform([request])
    } catch {
        let nsError = error as NSError
        fail("Vision failed on \(imagePath): \(nsError.localizedDescription) (domain \(nsError.domain), code \(nsError.code)). Re-run once; if it keeps failing, check that Vision framework is available on this macOS version.")
    }
}

// Fallback path when perform() throws even after AppKit init: run the same
// request through a CGImageSource-backed handler with explicit orientation.
if (request.results ?? []).isEmpty {
    let dataProvider = cgImage.dataProvider
    _ = dataProvider
    let altHandler = VNImageRequestHandler(cgImage: cgImage, orientation: .up, options: [:])
    do {
        try altHandler.perform([request])
    } catch {
        let nsError = error as NSError
        fail("Vision fallback also failed on \(imagePath): \(nsError.localizedDescription) (domain \(nsError.domain), code \(nsError.code)).")
    }
}

let observations = request.results ?? []
for observation in observations {
    if let candidate = observation.topCandidates(1).first {
        print(candidate.string)
    }
}
