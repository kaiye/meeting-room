import Foundation
import SQLite3

enum MeetingStorage {
    static func validate(_ target: URL, source: URL) throws {
        let path = target.resolvingSymlinksInPath().standardizedFileURL.path
        let old = source.resolvingSymlinksInPath().standardizedFileURL.path
        guard path != old, !path.hasPrefix(old + "/"),
              !FileManager.default.fileExists(atPath: target.path) else {
            throw Failure(desktopText("Choose another location. The new meeting folder must be outside the current folder and must not already exist.",
                                      "请选择其他位置。新数据目录须在当前目录以外，且不能与已有目录重名。"))
        }
    }

    // Called before starting the server. Publish the new folder only after the
    // SQLite snapshot, media files and stored absolute paths are all ready.
    static func copyLibrary(from source: URL, to target: URL) throws {
        try validate(target, source: source)
        let fm = FileManager.default
        let stage = target.deletingLastPathComponent().appendingPathComponent(".meeting-room-" + UUID().uuidString)
        try fm.createDirectory(at: stage, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: stage) }
        for name in ["meetings", "speakers"] {
            let entry = source.appendingPathComponent(name)
            if fm.fileExists(atPath: entry.path) {
                try fm.copyItem(at: entry, to: stage.appendingPathComponent(name))
            }
        }
        let name = "meetingroom.db"
        let snapshot = stage.appendingPathComponent(name)
        try execute("VACUUM INTO " + literal(snapshot.path), at: source.appendingPathComponent(name), writable: false)
        let prefix = literal(source.path + "/")
        let newPrefix = literal(target.path + "/")
        let updates = ["meetings", "speaker_clips"].map { table in
            "UPDATE \(table) SET audio_path = \(newPrefix) || substr(audio_path,length(\(prefix))+1) WHERE substr(audio_path,1,length(\(prefix))) = \(prefix);"
        }.joined(separator: "\n")
        try execute("BEGIN;\n" + updates + "\nCOMMIT;", at: snapshot, writable: true)
        try fm.moveItem(at: stage, to: target)
    }

    private static func literal(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "''") + "'"
    }

    private static func execute(_ sql: String, at url: URL, writable: Bool) throws {
        var db: OpaquePointer?
        let flags = writable ? SQLITE_OPEN_READWRITE : SQLITE_OPEN_READONLY
        let result = sqlite3_open_v2(url.path, &db, flags, nil)
        defer { sqlite3_close(db) }
        guard result == SQLITE_OK, sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else {
            throw Failure(String(cString: sqlite3_errmsg(db)))
        }
    }
}
