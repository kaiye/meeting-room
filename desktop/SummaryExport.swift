import Foundation

enum SummaryExport {
    static func save(title: String, text: String, in directory: URL) throws -> URL {
        let forbidden = CharacterSet.controlCharacters.union(CharacterSet(charactersIn: "\\/:*?\"<>|"))
        let trim = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "."))
        let cleaned = title.components(separatedBy: forbidden).joined(separator: "_").trimmingCharacters(in: trim)
        var stem = ""
        var byteCount = 0
        // Keep room for the extension and duplicate suffix under the filesystem's name limit.
        for character in cleaned.precomposedStringWithCanonicalMapping {
            byteCount += String(character).utf8.count
            if byteCount > 220 { break }
            stem.append(character)
        }
        stem = stem.trimmingCharacters(in: trim)
        if stem.isEmpty { stem = "会议纪要" }

        let data = Data(text.utf8)
        for index in 1...10_000 {
            let suffix = index == 1 ? "" : " (\(index))"
            let file = directory.appendingPathComponent("\(stem)\(suffix).md", isDirectory: false)
            do {
                try data.write(to: file, options: .withoutOverwriting)
                return file
            } catch let error as NSError where error.domain == NSCocoaErrorDomain &&
                error.code == NSFileWriteFileExistsError {
                continue
            }
        }
        throw CocoaError(.fileWriteFileExists)
    }
}
