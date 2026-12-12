import Foundation

@main
enum SummaryExportTests {
    static func main() throws {
        let fm = FileManager.default
        let dir = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: false)
        defer { try? fm.removeItem(at: dir) }

        let first = try SummaryExport.save(title: "周会/复盘", text: "# 纪要\n\n- 保留修订", in: dir)
        let second = try SummaryExport.save(title: "周会/复盘", text: "第二份", in: dir)
        precondition(first.lastPathComponent == "周会_复盘.md")
        precondition(second.lastPathComponent == "周会_复盘 (2).md")
        let content = try String(contentsOf: first, encoding: .utf8)
        precondition(content == "# 纪要\n\n- 保留修订")

        let link = dir.appendingPathComponent("symlink.md")
        try fm.createSymbolicLink(at: link, withDestinationURL: first)
        let third = try SummaryExport.save(title: "symlink", text: "不覆盖", in: dir)
        precondition(third.lastPathComponent == "symlink (2).md")
        let preserved = try String(contentsOf: first, encoding: .utf8)
        precondition(preserved == content)

        let unnamed = try SummaryExport.save(title: " .. ", text: "", in: dir)
        precondition(unnamed.lastPathComponent == "会议纪要.md")
        let long = try SummaryExport.save(title: String(repeating: "长", count: 300), text: "", in: dir)
        precondition(long.lastPathComponent.utf8.count <= 223)
        print("Summary export tests passed")
    }
}
