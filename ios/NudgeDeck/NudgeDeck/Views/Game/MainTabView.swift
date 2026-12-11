import PostHog
import SwiftUI

private enum AppTab: Hashable {
    case deck
    case inbox
    case timeline
    case recap
    case settings
}

struct MainTabView: View {
    @EnvironmentObject private var store: GameStore
    @ObservedObject private var notificationRouter = NotificationRouter.shared
    @ObservedObject private var notifications = NotificationService.shared
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL
    @State private var selectedTab: AppTab = .deck
    @State private var activePrimerMilestone: NotificationPrimerMilestone?

    private var seasonEnded: Bool {
        store.couple?.status == .ended
    }

    var body: some View {
        TabView(selection: $selectedTab) {
            if !seasonEnded {
                HandView()
                    .tabItem { Label("Deck", systemImage: "rectangle.stack.fill") }
                    .tag(AppTab.deck)
                InboxView()
                    .tabItem { Label("Inbox", systemImage: "tray.full.fill") }
                    .badge(store.inbox.needsAttentionCount)
                    .tag(AppTab.inbox)
            }
            TimelineScreen()
                .tabItem { Label("Timeline", systemImage: "clock.fill") }
                .tag(AppTab.timeline)
            RecapView()
                .tabItem { Label("Recap", systemImage: "trophy.fill") }
                .tag(AppTab.recap)
            SettingsView()
                .tabItem { Label("Settings", systemImage: "gearshape.fill") }
                .tag(AppTab.settings)
        }
        .onAppear {
            syncSelectedTab()
            applyPendingNotificationRoute()
        }
        .task(id: store.couple?.id) {
            await evaluateNotificationPrimer()
        }
        .onChange(of: store.couple?.status) { _, status in
            syncSelectedTab()
            applyPendingNotificationRoute()
            if status != .active {
                activePrimerMilestone = nil
            } else {
                Task { await evaluateNotificationPrimer() }
            }
        }
        .onChange(of: store.timelineLoaded) { _, _ in
            Task { await evaluateNotificationPrimer() }
        }
        .onChange(of: store.hasCompletedActionNudge) { _, _ in
            Task { await evaluateNotificationPrimer() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                Task { await evaluateNotificationPrimer() }
            }
        }
        .onChange(of: notificationRouter.destination) { _, _ in
            applyPendingNotificationRoute()
        }
        .fullScreenCover(item: $activePrimerMilestone) { milestone in
            NotificationPrimerView(
                milestone: milestone,
                partnerName: store.partnerName,
                authorizationStatus: notifications.authorizationStatus,
                onEnable: {
                    await handlePrimerEnable(milestone: milestone)
                },
                onDecline: {
                    handlePrimerDecline(milestone: milestone)
                }
            )
            .interactiveDismissDisabled(true)
        }
    }

    private func evaluateNotificationPrimer() async {
        guard !store.isPreview else { return }
        let status = await notifications.refreshAuthorizationStatus()
        if activePrimerMilestone != nil {
            if status == .authorized || status == .provisional || status == .ephemeral {
                activePrimerMilestone = nil
            }
            return
        }
        guard let milestone = NotificationPrimerPolicy.nextMilestone(
            couple: store.couple,
            timelineLoaded: store.timelineLoaded,
            hasCompletedActionNudge: store.hasCompletedActionNudge,
            authorizationStatus: status,
            handledKeys: notifications.handledPrimerKeys()
        ) else { return }
        activePrimerMilestone = milestone
        PostHogSDK.shared.capture(
            "notification_primer_shown",
            properties: [
                "milestone": milestone.rawValue,
                "auth_status": "\(status.rawValue)",
            ]
        )
    }

    private func handlePrimerEnable(milestone: NotificationPrimerMilestone) async {
        PostHogSDK.shared.capture(
            "notification_primer_accepted",
            properties: ["milestone": milestone.rawValue]
        )
        let wasDenied = notifications.authorizationStatus == .denied
        if !wasDenied {
            let granted = await notifications.requestAuthorization()
            PostHogSDK.shared.capture(
                "notification_permission_resolved",
                properties: [
                    "granted": granted,
                    "milestone": milestone.rawValue,
                ]
            )
        }
        if let coupleId = store.couple?.id {
            notifications.markPrimerHandled(
                coupleId: coupleId,
                milestone: milestone,
                hasCompletedActionNudge: store.hasCompletedActionNudge
            )
        }
        activePrimerMilestone = nil
        if wasDenied, let url = URL(string: UIApplication.openSettingsURLString) {
            openURL(url)
        }
    }

    private func handlePrimerDecline(milestone: NotificationPrimerMilestone) {
        PostHogSDK.shared.capture(
            "notification_primer_declined",
            properties: ["milestone": milestone.rawValue]
        )
        if let coupleId = store.couple?.id {
            notifications.markPrimerHandled(
                coupleId: coupleId,
                milestone: milestone,
                hasCompletedActionNudge: store.hasCompletedActionNudge
            )
        }
        activePrimerMilestone = nil
    }

    private func syncSelectedTab() {
        if seasonEnded {
            if selectedTab == .deck || selectedTab == .inbox {
                selectedTab = .recap
            }
        }
    }

    private func applyPendingNotificationRoute() {
        guard let destination = notificationRouter.destination else { return }
        selectedTab = tab(for: destination)
        notificationRouter.consume()
    }

    private func tab(for destination: NotificationDestination) -> AppTab {
        switch destination {
        case .inbox:
            return seasonEnded ? .recap : .inbox
        case .deck:
            return seasonEnded ? .recap : .deck
        case .timeline:
            return .timeline
        case .recap:
            return .recap
        }
    }
}

struct SeasonHeader: View {
    let couple: Couple

    var body: some View {
        TimelineView(.periodic(from: .now, by: 3600)) { context in
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(couple.status == .ended ? "Season over" : "\(GameFormatting.daysLeft(endsAt: couple.endsAt, now: context.date)) days left")
                        .font(.subheadline.weight(.semibold))
                    Spacer()
                    Text(GameFormatting.timeframeLabel(days: Int(couple.timeframeDays)) + " season")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                ProgressView(value: GameFormatting.seasonProgress(startedAt: couple.startedAt, endsAt: couple.endsAt, now: context.date))
                    .tint(Theme.brand)
            }
        }
    }
}

#if DEBUG
#Preview("Main tabs") {
    MainTabView().previewEnvironment()
}

#Preview("Main tabs · Dark") {
    MainTabView().previewEnvironment()
        .preferredColorScheme(.dark)
}

#Preview("Main tabs · season over") {
    MainTabView().previewEnvironment(.previewEnded())
}

#Preview("Main tabs · season over · Dark") {
    MainTabView().previewEnvironment(.previewEnded())
        .preferredColorScheme(.dark)
}

#Preview("Season header", traits: .sizeThatFitsLayout) {
    SeasonHeader(couple: PreviewData.pairedCouple).padding()
}
#endif
