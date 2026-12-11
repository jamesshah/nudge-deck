import SwiftUI
import UserNotifications

/// Public legal and support pages, linked from Settings and the sign-in screen.
enum LegalLinks {
    static let privacyPolicy = URL(string: "https://nudgedeck.app/privacy.html")!
    static let termsOfService = URL(string: "https://nudgedeck.app/terms.html")!
    static let support = URL(string: "mailto:hello@nudgedeck.app")!
}

struct SettingsView: View {
    @EnvironmentObject private var session: SessionStore
    @EnvironmentObject private var store: GameStore
    @ObservedObject private var notifications = NotificationService.shared
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL

    @State private var name = ""
    @State private var remindersEnabled = true
    @State private var quietEnabled = false
    @State private var quietStart = GameFormatting.date(fromMinutes: 22 * 60)
    @State private var quietEnd = GameFormatting.date(fromMinutes: 7 * 60)
    /// Last successfully saved quiet hours (`nil` = off). Draft is compared against this.
    @State private var savedQuietHours: QuietHours?
    @State private var loaded = false
    @State private var showingCustomCard = false
    @State private var confirmingStartNewSeason = false
    @State private var confirmingUnpair = false
    @State private var confirmingSignOut = false
    @State private var confirmingDeleteAccount = false

    private var me: Player? { store.couple?.me }
    private var canManageSeason: Bool {
        guard let status = store.couple?.status else { return false }
        return status == .active || status == .ended
    }

    private var seasonAlreadyOver: Bool {
        store.couple?.status == .ended
    }

    /// True when the draft differs from the last saved quiet-hours setting.
    private var hasUnsavedQuietHours: Bool {
        guard loaded else { return false }
        if quietEnabled {
            let start = GameFormatting.minutes(from: quietStart)
            let end = GameFormatting.minutes(from: quietEnd)
            guard let saved = savedQuietHours else { return true }
            return saved.startMinutes != start || saved.endMinutes != end
        }
        return savedQuietHours != nil
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Profile") {
                    HStack {
                        TextField("Name", text: $name)
                            .textContentType(.givenName)
                        if let me, name.trimmingCharacters(in: .whitespaces) != me.name, !name.trimmingCharacters(in: .whitespaces).isEmpty {
                            Button("Save") { Task { await store.rename(to: name.trimmingCharacters(in: .whitespaces)) } }
                        }
                    }
                    if let me {
                        LabeledContent("Time zone", value: me.timeZone)
                    }
                }

                Section {
                    notificationsStatusRow
                    Toggle(
                        "Reminders",
                        isOn: Binding(
                            get: { remindersEnabled },
                            set: { newValue in
                                let previous = remindersEnabled
                                remindersEnabled = newValue
                                Task {
                                    if !(await store.setRemindersEnabled(newValue)) {
                                        remindersEnabled = previous
                                    }
                                }
                            }
                        )
                    )
                    .disabled(store.isWorking || me == nil)
                } header: {
                    Text("Notifications")
                } footer: {
                    Text("Gentle reminders when a Nudge or proof is waiting, your Deck has been quiet, or your season is wrapping up. Respects your quiet hours.")
                }

                Section {
                    Toggle("Quiet hours", isOn: $quietEnabled)
                    if quietEnabled {
                        DatePicker("From", selection: $quietStart, displayedComponents: .hourAndMinute)
                        DatePicker("Until", selection: $quietEnd, displayedComponents: .hourAndMinute)
                    }
                    Button {
                        Task { await saveQuietHours() }
                    } label: {
                        if store.isWorking {
                            ProgressView().frame(maxWidth: .infinity)
                        } else {
                            Text(hasUnsavedQuietHours ? "Save quiet hours" : "Quiet hours saved")
                                .frame(maxWidth: .infinity)
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(store.isWorking || !hasUnsavedQuietHours)
                } footer: {
                    Text("Nudges \(store.partnerName) sends during quiet hours are held and delivered when they end.")
                }

                Section("Season") {
                    if let couple = store.couple {
                        LabeledContent("Length", value: GameFormatting.timeframeLabel(days: Int(couple.timeframeDays)))
                        if let end = couple.endsAt {
                            LabeledContent(couple.status == .ended ? "Ended" : "Ends",
                                           value: Date(timeIntervalSince1970: end / 1000).formatted(date: .abbreviated, time: .shortened))
                        }
                        if let partner = couple.partner {
                            LabeledContent("Partner", value: partner.name)
                        }
                    }
                    Button("Write a custom Nudge (\(Int(store.hand.customCardsLeftToWrite)) left)") {
                        showingCustomCard = true
                    }
                    .disabled(store.hand.customCardsLeftToWrite < 1 || store.couple?.status != .active)
                }

                if canManageSeason {
                    Section {
                        Button("Start new season") {
                            confirmingStartNewSeason = true
                        }
                        .disabled(store.isWorking)
                        Button("Unpair", role: .destructive) {
                            confirmingUnpair = true
                        }
                        .disabled(store.isWorking)
                    } footer: {
                        Text(seasonAlreadyOver
                            ? "Start a new season with \(store.partnerName), or unpair to invite someone else."
                            : "Start a new season early with \(store.partnerName), or unpair to end and leave pairing.")
                    }
                }

                Section {
                    Button("Sign out", role: .destructive) {
                        confirmingSignOut = true
                    }
                    .disabled(session.isWorking)
                    .accessibilityIdentifier("openSignOut")
                    Button("Delete account", role: .destructive) {
                        confirmingDeleteAccount = true
                    }
                    .disabled(session.isWorking || store.isWorking)
                    .accessibilityIdentifier("openDeleteAccount")
                } footer: {
                    Text("Delete account permanently removes your profile and unpairs you if you're in a season.")
                }

                Section("About") {
                    Link(destination: LegalLinks.privacyPolicy) {
                        Label("Privacy Policy", systemImage: "hand.raised")
                    }
                    .accessibilityIdentifier("openPrivacyPolicy")
                    Link(destination: LegalLinks.termsOfService) {
                        Label("Terms of Service", systemImage: "doc.text")
                    }
                    .accessibilityIdentifier("openTermsOfService")
                    Link(destination: LegalLinks.support) {
                        Label("Contact Support", systemImage: "envelope")
                    }
                    .accessibilityIdentifier("openSupport")
                    LabeledContent("Version", value: Self.appVersion)
                }
            }
            .scrollContentBackground(.hidden)
            .background(Theme.canvas)
            .navigationTitle("Settings")
            .sheet(isPresented: $showingCustomCard) { CustomCardSheet() }
            .sheet(isPresented: $confirmingStartNewSeason) {
                StartNewSeasonSheet(seasonAlreadyOver: seasonAlreadyOver)
                    .presentationDetents([.medium, .large])
                    .environmentObject(store)
            }
            .sheet(isPresented: $confirmingUnpair) {
                UnpairSheet(seasonAlreadyOver: seasonAlreadyOver)
                    .presentationDetents([.medium, .large])
                    .environmentObject(store)
            }
            .sheet(isPresented: $confirmingSignOut) {
                SignOutSheet()
                    .presentationDetents([.medium, .large])
                    .environmentObject(session)
            }
            .sheet(isPresented: $confirmingDeleteAccount) {
                DeleteAccountSheet()
                    .presentationDetents([.medium, .large])
                    .environmentObject(session)
                    .environmentObject(store)
            }
            .onAppear(perform: loadFromProfile)
            .task {
                if !store.isPreview {
                    await notifications.refreshAuthorizationStatus()
                }
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active && !store.isPreview {
                    Task { await notifications.refreshAuthorizationStatus() }
                }
            }
            .onChange(of: me?.remindersEnabled) { _, newValue in
                if let newValue { remindersEnabled = newValue }
            }
            .onChange(of: me) { previous, current in
                syncFromProfile(previous: previous, current: current)
            }
        }
    }

    @ViewBuilder
    private var notificationsStatusRow: some View {
        switch notifications.authorizationStatus {
        case .authorized, .provisional, .ephemeral:
            LabeledContent("Push notifications", value: "On")
        case .notDetermined:
            Button("Turn on notifications") {
                Task { _ = await notifications.requestAuthorization() }
            }
        case .denied:
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Push notifications")
                    Text("Turned off in iOS Settings")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Button("Open Settings") {
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        openURL(url)
                    }
                }
            }
        @unknown default:
            Button("Open Settings") {
                if let url = URL(string: UIApplication.openSettingsURLString) {
                    openURL(url)
                }
            }
        }
    }

    private func loadFromProfile() {
        guard !loaded, let me else { return }
        name = me.name
        remindersEnabled = me.areRemindersEnabled
        applySavedQuietHours(me.quietHours)
        loaded = true
    }

    /// Picks up a profile that loads after `onAppear` or changes elsewhere, without
    /// overwriting edits the user hasn't saved yet.
    private func syncFromProfile(previous: Player?, current: Player?) {
        guard let current else { return }
        guard loaded else {
            loadFromProfile()
            return
        }
        if name == previous?.name {
            name = current.name
        }
        if !hasUnsavedQuietHours, current.quietHours != savedQuietHours {
            applySavedQuietHours(current.quietHours)
        }
    }

    private func applySavedQuietHours(_ quiet: QuietHours?) {
        savedQuietHours = quiet
        quietEnabled = quiet != nil
        if let quiet {
            quietStart = GameFormatting.date(fromMinutes: quiet.startMinutes)
            quietEnd = GameFormatting.date(fromMinutes: quiet.endMinutes)
        }
    }

    static var appVersion: String {
        let info = Bundle.main.infoDictionary
        let version = info?["CFBundleShortVersionString"] as? String ?? "?"
        let build = info?["CFBundleVersion"] as? String ?? "?"
        return "\(version) (\(build))"
    }

    private func saveQuietHours() async {
        guard loaded, hasUnsavedQuietHours else { return }
        let start = GameFormatting.minutes(from: quietStart)
        let end = GameFormatting.minutes(from: quietEnd)
        if quietEnabled {
            if await store.setQuietHours(startMinutes: start, endMinutes: end) {
                savedQuietHours = QuietHours(startMinutes: start, endMinutes: end)
            }
        } else if await store.setQuietHours(startMinutes: nil, endMinutes: nil) {
            savedQuietHours = nil
        }
    }
}

#if DEBUG
#Preview("Settings") {
    SettingsView().previewEnvironment()
}

#Preview("Settings · dark") {
    SettingsView()
        .previewEnvironment()
        .preferredColorScheme(.dark)
}
#endif
