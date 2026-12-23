// CloudyEar — a long-lived local ASR helper for CloudyAI.
//
// Underdog Bark 3.0 Clean (CoreML, Neural Engine) via FluidAudio.
//
// Bark 3.0 Clean is Underdog Bark 3.0 Plus post-trained to drop fillers, false
// starts and repeated words, which is what we want feeding the answer engine.
// Plain Bark 3.0 Plus has no FluidAudio-compatible CoreML build (its encoder
// ships as an .mlpackage with the decoder in Python), so Clean is the closest
// Plus-lineage model this helper can load.
// The process loads the model once and then answers one JSON request per line:
//
//   in : {"id": 1, "pcm": "<base64 Int16 LE, 16 kHz mono>"}
//   in : {"id": 2, "pcm": "...", "caption": "them"}     (live caption; see RequestQueue)
//   in : {"id": 3, "path": "/tmp/utterance.wav"}
//   out: {"id": 1, "text": "Can you explain database indexes?"}
//
// A caption overtaken by a newer one is answered with "skipped": true.
//
// Events are emitted on stdout with an `event` key ("loading", "progress",
// "ready"), errors carry `id` + `error`. Logs go to stderr only.
//
// `CloudyEar --transcribe file.wav` runs one file and exits; `--models-dir`
// overrides the default ~/Library/Application Support/FluidAudio/Models cache.

import Foundation
import FluidAudio

private let stdout = FileHandle.standardOutput

private let writeLock = NSLock()

private func writeLine(_ handle: FileHandle, _ line: String) {
    guard let data = (line + "\n").data(using: .utf8) else { return }
    writeLock.withLock { handle.write(data) }
}

private func emit(_ object: [String: Any]) {
    guard
        let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
        let text = String(data: data, encoding: .utf8)
    else { return }
    writeLine(stdout, text)
}

/// Base64 Int16 LE samples as the Float32 the model takes.
private func decodePCM(_ base64: String) -> [Float]? {
    guard let data = Data(base64Encoded: base64), !data.isEmpty, data.count % 2 == 0 else { return nil }
    return data.withUnsafeBytes { raw in
        (0..<(data.count / 2)).map { index in
            Float(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: index * 2, as: Int16.self))) / 32768
        }
    }
}

private func argument(_ name: String) -> String? {
    let args = CommandLine.arguments
    guard let index = args.firstIndex(of: name), index + 1 < args.count else { return nil }
    return args[index + 1]
}

@main
struct CloudyEar {
    static func main() async {
        // The line protocol owns stdout; keep library chatter off it.
        AppLogger.minimumLevel = .warning
        AppLogger.mirrorsToConsole = false

        let oneShot = argument("--transcribe")

        emit(["event": "loading"])

        // FluidAudio caches one folder per repo under <FluidAudio>/Models.
        let modelsBase =
            argument("--models-dir").map { URL(fileURLWithPath: $0, isDirectory: true) }
            ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
                .appendingPathComponent("FluidAudio", isDirectory: true)
                .appendingPathComponent("Models", isDirectory: true)
        let repoDir = modelsBase.appendingPathComponent("bark-3.0-coreml", isDirectory: true)

        let manager = AsrManager()
        do {
            let models = try await AsrModels.downloadAndLoad(
                to: repoDir,
                version: .bark3Clean,
                progressHandler: { progress in
                    emit(["event": "progress", "percent": Int((progress.fractionCompleted * 100).rounded())])
                })
            try await manager.loadModels(models)
        } catch {
            emit(["event": "error", "error": "\(error)"])
            exit(1)
        }
        emit(["event": "ready"])

        // Bark 3.0 is stateless per utterance: every request gets a fresh decoder state.
        func transcribe(_ request: Request) async throws -> (text: String, ms: Int, audioMs: Int) {
            var state = TdtDecoderState.make(decoderLayers: await manager.decoderLayerCount)
            let started = Date()
            let result: ASRResult
            if let samples = request.samples {
                result = try await manager.transcribe(samples, decoderState: &state)
            } else {
                result = try await manager.transcribe(
                    URL(fileURLWithPath: request.path ?? ""), decoderState: &state)
            }
            let ms = Int(Date().timeIntervalSince(started) * 1000)
            return (result.text, ms, Int((result.duration * 1000).rounded()))
        }

        if let oneShot {
            do {
                let result = try await transcribe(
                    Request(id: 0, path: oneShot, samples: nil, captionOf: nil))
                emit(["text": result.text, "ms": result.ms, "audioMs": result.audioMs])
                exit(0)
            } catch {
                emit(["error": "\(error)"])
                exit(1)
            }
        }

        let queue = RequestQueue()
        Thread.detachNewThread {
            while let line = readLine(strippingNewline: true) {
                guard
                    let data = line.data(using: .utf8),
                    let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
                else { continue }

                let id = json["id"] as? Int ?? 0
                let path = json["path"] as? String
                let samples = (json["pcm"] as? String).flatMap(decodePCM)
                guard path != nil || samples != nil else {
                    emit(["id": id, "error": "missing pcm or path"])
                    continue
                }
                let request = Request(
                    id: id, path: path, samples: samples, captionOf: json["caption"] as? String)
                if let replaced = queue.push(request) {
                    emit(["id": replaced.id, "text": "", "skipped": true])
                }
            }
            queue.close()
        }

        while let request = queue.next() {
            do {
                let result = try await transcribe(request)
                emit(["id": request.id, "text": result.text, "ms": result.ms, "audioMs": result.audioMs])
            } catch {
                emit(["id": request.id, "error": "\(error)"])
            }
        }
    }
}
