import Foundation

/// One transcription request, already parsed from its JSON line.
struct Request: Sendable {
    let id: Int
    let path: String?
    let samples: [Float]?
    /// Captions name their speaker here; a final leaves it empty.
    let captionOf: String?
}

/// Requests waiting for the model. Stdin is read on its own thread, so a final
/// that arrives during a decode is seen at once and goes ahead of any caption.
/// Only the newest caption per speaker is kept: older ones are already stale.
final class RequestQueue: @unchecked Sendable {
    private let condition = NSCondition()
    private var finals: [Request] = []
    private var captions: [Request] = []
    private var closed = false

    /// Returns the caption this request replaced, which still needs a reply.
    func push(_ request: Request) -> Request? {
        condition.lock()
        defer {
            condition.signal()
            condition.unlock()
        }
        guard let speaker = request.captionOf else {
            finals.append(request)
            return nil
        }
        if let index = captions.firstIndex(where: { $0.captionOf == speaker }) {
            let old = captions[index]
            captions[index] = request
            return old
        }
        captions.append(request)
        return nil
    }

    func close() {
        condition.lock()
        closed = true
        condition.signal()
        condition.unlock()
    }

    /// Blocks until there is work; nil once stdin closed and the queue is empty.
    func next() -> Request? {
        condition.lock()
        defer { condition.unlock() }
        while true {
            if !finals.isEmpty { return finals.removeFirst() }
            if !captions.isEmpty { return captions.removeFirst() }
            if closed { return nil }
            condition.wait()
        }
    }
}
