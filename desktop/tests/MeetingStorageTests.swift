import Foundation
import SQLite3

@main
enum MeetingStorageTests {
    static func main() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? fm.removeItem(at: root) }
        let old = root.appendingPathComponent("旧目录 O'Brien")
        let next = root.appendingPathComponent("New library")
        try fm.createDirectory(at: old, withIntermediateDirectories: true)
        var db: OpaquePointer?
        precondition(sqlite3_open(old.appendingPathComponent("meetingroom.db").path, &db) == SQLITE_OK)
        defer { sqlite3_close(db) }
        precondition(sqlite3_exec(db, "PRAGMA journal_mode=WAL", nil, nil, nil) == SQLITE_OK)
        for (table, folder) in [("meetings", "meetings"), ("speaker_clips", "speakers")] {
            let dir = old.appendingPathComponent(folder)
            try fm.createDirectory(at: dir, withIntermediateDirectories: false)
            let audio = dir.appendingPathComponent("sample.wav")
            try Data([1, 2, 3]).write(to: audio)
            let escaped = audio.path.replacingOccurrences(of: "'", with: "''")
            let sql = "CREATE TABLE \(table)(audio_path TEXT); INSERT INTO \(table) VALUES ('\(escaped)')"
            precondition(sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK)
        }
        try MeetingStorage.copyLibrary(from: old, to: next)
        var copy: OpaquePointer?
        precondition(sqlite3_open_v2(next.appendingPathComponent("meetingroom.db").path, &copy, SQLITE_OPEN_READONLY, nil) == SQLITE_OK)
        defer { sqlite3_close(copy) }
        for (table, folder) in [("meetings", "meetings"), ("speaker_clips", "speakers")] {
            var row: OpaquePointer?
            precondition(sqlite3_prepare_v2(copy, "SELECT audio_path FROM \(table)", -1, &row, nil) == SQLITE_OK)
            defer { sqlite3_finalize(row) }
            precondition(sqlite3_step(row) == SQLITE_ROW)
            let path = String(cString: sqlite3_column_text(row, 0))
            precondition(path == next.appendingPathComponent(folder + "/sample.wav").path)
            let bytes = try Data(contentsOf: URL(fileURLWithPath: path))
            precondition(bytes == Data([1, 2, 3]))
        }
        for invalid in [next, old.appendingPathComponent("nested")] {
            do { try MeetingStorage.copyLibrary(from: old, to: invalid); fatalError("Expected refusal") }
            catch { }
        }
        let failed = root.appendingPathComponent("incomplete")
        do { try MeetingStorage.copyLibrary(from: root.appendingPathComponent("missing"), to: failed); fatalError("Expected failure") }
        catch { precondition(!fm.fileExists(atPath: failed.path)) }
    }
}
