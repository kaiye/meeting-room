import AppKit
import Sparkle

// Only the native host owns update preferences and the trusted feed URL.
@MainActor
final class DesktopUpdates: NSObject, SPUUpdaterDelegate {
    private lazy var controller = SPUStandardUpdaterController(startingUpdater: false, updaterDelegate: self, userDriverDelegate: nil)
    private let idle: () async -> Bool
    private var relaunch: Task<Void, Never>?
    private(set) var installPending = false
    private var available = ""
    private var current = false

    init(idle: @escaping () async -> Bool) {
        self.idle = idle
    }

    func start() {
        controller.startUpdater()
    }

    func handle(_ action: String, enabled: Bool? = nil) -> [String: Any] {
        let updater = controller.updater
        switch action {
        case "checkForUpdates":
            if updater.canCheckForUpdates {
                current = false
                controller.checkForUpdates(nil)
            }
        case "automaticChecks":
            if let enabled {
                if !enabled { updater.automaticallyDownloadsUpdates = false }
                updater.automaticallyChecksForUpdates = enabled
            }
        case "automaticInstall":
            if let enabled, updater.automaticallyChecksForUpdates && updater.allowsAutomaticUpdates {
                updater.automaticallyDownloadsUpdates = enabled
            }
        default: break
        }
        return [
            "version": Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "",
            "build": Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "",
            "checks": updater.automaticallyChecksForUpdates,
            "install": updater.automaticallyDownloadsUpdates && updater.automaticallyChecksForUpdates,
            "canInstall": updater.allowsAutomaticUpdates && updater.automaticallyChecksForUpdates,
            "canCheck": updater.canCheckForUpdates,
            "lastCheck": updater.lastUpdateCheckDate?.timeIntervalSince1970 ?? 0,
            "current": current,
            "available": available,
            "waiting": relaunch != nil,
            "installPending": installPending,
        ]
    }

    func updater(_ updater: SPUUpdater, didFindValidUpdate item: SUAppcastItem) {
        available = item.displayVersionString
        current = false
    }

    func updaterDidNotFindUpdate(_ updater: SPUUpdater, error: Error) {
        available = ""
        let reason = ((error as NSError).userInfo[SPUNoUpdateFoundReasonKey] as? NSNumber)?.int32Value
        current = reason == SPUNoUpdateFoundReason.onLatestVersion.rawValue ||
            reason == SPUNoUpdateFoundReason.onNewerThanLatestVersion.rawValue
    }

    func updater(_ updater: SPUUpdater, userDidMake choice: SPUUserUpdateChoice,
                 forUpdate item: SUAppcastItem, state: SPUUserUpdateState) {
        if choice == .skip {
            available = ""
            cancelPendingInstall()
        }
    }

    func updater(_ updater: SPUUpdater, didAbortWithError error: Error) {
        let failure = error as NSError
        guard failure.domain == SUSparkleErrorDomain else { return }
        // A failed background feed check doesn't cancel an already staged update.
        if failure.code >= Int(SUError.fileCopyFailure.rawValue) && failure.code < Int(SUError.incorrectAPIUsageError.rawValue) {
            cancelPendingInstall()
        }
    }

    private func cancelPendingInstall() {
        relaunch?.cancel()
        relaunch = nil
        installPending = false
    }

    func updater(_ updater: SPUUpdater, willInstallUpdateOnQuit item: SUAppcastItem,
                 immediateInstallationBlock immediateInstallHandler: @escaping () -> Void) -> Bool {
        installPending = true
        return false // Sparkle owns the pending installation until the user quits.
    }

    func updater(_ updater: SPUUpdater, willInstallUpdate item: SUAppcastItem) {
        installPending = true
    }

    func updater(_ updater: SPUUpdater, shouldPostponeRelaunchForUpdate item: SUAppcastItem,
                 untilInvokingBlock installHandler: @escaping () -> Void) -> Bool {
        installPending = true
        relaunch?.cancel()
        relaunch = Task { [weak self] in
            guard let self else { return }
            while !(await idle()) {
                do { try await Task.sleep(for: .seconds(4)) } catch { return }
            }
            guard !Task.isCancelled else { return }
            relaunch = nil
            installHandler()
        }
        return true
    }

    // Returning terminateLater puts AppKit in a modal run loop. A quit requested
    // from the main queue can block other main-queue tasks until we reply.
    static func checkBeforeQuit(at origin: URL, instance: String,
                                completion: @escaping @MainActor @Sendable (Bool) -> Void) {
        Task.detached {
            let idle = await serverIdle(at: origin, instance: instance)
            RunLoop.main.perform(inModes: [.modalPanel, .default]) {
                MainActor.assumeIsolated { completion(idle) }
            }
        }
    }

    nonisolated static func serverIdle(at origin: URL, instance: String, session: URLSession = .shared) async -> Bool {
        let url = origin.appendingPathComponent("healthz").appending(queryItems: [URLQueryItem(name: "update", value: "1")])
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 3)
        guard let (_, response) = try? await session.data(for: request),
              let http = response as? HTTPURLResponse, http.statusCode == 200,
              http.value(forHTTPHeaderField: "X-Meeting-Room-Instance") == instance else { return false }
        return http.value(forHTTPHeaderField: "X-Meeting-Room-Idle") == "1"
    }
}
