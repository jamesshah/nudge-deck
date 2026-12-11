import SwiftUI
import UserNotifications

struct NotificationPrimerView: View {
    let milestone: NotificationPrimerMilestone
    let partnerName: String
    let authorizationStatus: UNAuthorizationStatus
    let onEnable: () async -> Void
    let onDecline: () -> Void

    @State private var isRequesting = false

    private var isDenied: Bool {
        authorizationStatus == .denied
    }

    private var headline: String {
        switch milestone {
        case .seasonStarted:
            return "Don't miss a Nudge from \(partnerName)"
        case .firstNudgeCompleted:
            return "First Nudge complete!"
        }
    }

    private var message: String {
        if isDenied {
            return "Notifications are turned off in iOS Settings. Turn them on there to catch \(partnerName)'s Nudges and proofs right away. Your quiet hours are always respected."
        }
        switch milestone {
        case .seasonStarted:
            return "Know the moment \(partnerName) sends a Nudge, shares proof, or when your season wraps up. Your quiet hours are always respected."
        case .firstNudgeCompleted:
            return "Keep the momentum going — turn on notifications so you catch \(partnerName)'s next Nudge right away. Your quiet hours are always respected."
        }
    }

    private var previewTitle: String {
        switch milestone {
        case .seasonStarted:
            return "👀 You've been nudged."
        case .firstNudgeCompleted:
            return "Nudge complete 🫡"
        }
    }

    private var previewBody: String {
        switch milestone {
        case .seasonStarted:
            return "Your person sent you something."
        case .firstNudgeCompleted:
            return "Nice work."
        }
    }

    private var primaryLabel: String {
        isDenied ? "Open Settings" : "Turn on notifications"
    }

    var body: some View {
        GeometryReader { proxy in
            ScrollView {
                VStack(spacing: 0) {
                    Spacer(minLength: 24)
                    content
                    Spacer(minLength: 24)
                }
                .padding(.horizontal, 24)
                .frame(maxWidth: 520)
                .frame(maxWidth: .infinity, minHeight: proxy.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .background(Theme.canvas.ignoresSafeArea())
    }

    private var content: some View {
        VStack(spacing: 28) {
            ZStack {
                Circle()
                    .fill(Theme.brandTint)
                    .frame(width: 76, height: 76)
                Image(systemName: "bell.badge.fill")
                    .font(.system(size: 34, weight: .semibold))
                    .foregroundStyle(Theme.brand)
            }
            .accessibilityHidden(true)

            notificationPreview

            VStack(spacing: 12) {
                Text(headline)
                    .font(.title2.weight(.bold))
                    .multilineTextAlignment(.center)
                Text(message)
                    .font(.body)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }

            VStack(spacing: 14) {
                Button {
                    Task {
                        isRequesting = true
                        await onEnable()
                        isRequesting = false
                    }
                } label: {
                    Group {
                        if isRequesting {
                            ProgressView()
                                .tint(.white)
                        } else {
                            Text(primaryLabel)
                                .fontWeight(.semibold)
                        }
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .tint(Theme.brand)
                .controlSize(.large)
                .disabled(isRequesting)
                .accessibilityIdentifier("notificationPrimerAllow")

                Button("Not now", action: onDecline)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 6)
                    .disabled(isRequesting)
                    .accessibilityIdentifier("notificationPrimerDecline")
            }
        }
    }

    private var notificationPreview: some View {
        HStack(spacing: 12) {
            Image("BrandIcon")
                .renderingMode(.original)
                .resizable()
                .scaledToFit()
                .frame(width: 38, height: 38)
                .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text(previewTitle)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.primaryText)
                    Spacer(minLength: 8)
                    Text("now")
                        .font(.caption)
                        .foregroundStyle(Theme.secondaryText)
                }
                Text(previewBody)
                    .font(.subheadline)
                    .foregroundStyle(Theme.secondaryText)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .calmSurface(radius: 18)
        .accessibilityElement(children: .combine)
    }
}

#if DEBUG
#Preview("Primer · season started") {
    NotificationPrimerView(
        milestone: .seasonStarted,
        partnerName: "Theo",
        authorizationStatus: .notDetermined,
        onEnable: {},
        onDecline: {}
    )
}

#Preview("Primer · season started · dark") {
    NotificationPrimerView(
        milestone: .seasonStarted,
        partnerName: "Theo",
        authorizationStatus: .notDetermined,
        onEnable: {},
        onDecline: {}
    )
    .preferredColorScheme(.dark)
}

#Preview("Primer · first nudge completed") {
    NotificationPrimerView(
        milestone: .firstNudgeCompleted,
        partnerName: "Theo",
        authorizationStatus: .notDetermined,
        onEnable: {},
        onDecline: {}
    )
}

#Preview("Primer · denied / Settings") {
    NotificationPrimerView(
        milestone: .firstNudgeCompleted,
        partnerName: "Theo",
        authorizationStatus: .denied,
        onEnable: {},
        onDecline: {}
    )
}

#Preview("Primer · SE", traits: .fixedLayout(width: 375, height: 667)) {
    NotificationPrimerView(
        milestone: .seasonStarted,
        partnerName: "Theo",
        authorizationStatus: .notDetermined,
        onEnable: {},
        onDecline: {}
    )
}

#Preview("Primer · Pro Max", traits: .fixedLayout(width: 440, height: 956)) {
    NotificationPrimerView(
        milestone: .seasonStarted,
        partnerName: "Theo",
        authorizationStatus: .notDetermined,
        onEnable: {},
        onDecline: {}
    )
}
#endif
