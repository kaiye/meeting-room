import Foundation

@main
enum SystemPCMTests {
    static func main() {
        let mix = SystemPCM()
        func append(_ remote: [Int16]) { remote.withUnsafeBufferPointer(mix.append) }
        func render(_ mic: [Int16]) -> [Int16] {
            mic.withUnsafeBufferPointer(mix.mix).withUnsafeBytes { Array($0.bindMemory(to: Int16.self)) }
        }

        append([100])
        precondition(render([10, 11]) == [10, 11])
        mix.setEnabled(true)
        append([1000, 1200, 2000])
        precondition(render([500, 0]) == [1500, 1200])
        precondition(render([31000, 10]) == [32767, 10])
        append([7000])
        mix.setEnabled(false)
        append([8000])
        mix.setEnabled(true)
        precondition(render([10, 11]) == [10, 11])
        append(Array(repeating: 12, count: 3000))
        append(Array(repeating: 13, count: 3000))
        let result = render(Array(repeating: 0, count: 5000))
        precondition(result[0] == 12 && result[1095] == 12 && result[1096] == 13)
        precondition(result[4095] == 13 && result[4096] == 0)
        print("System PCM tests passed")
    }
}
