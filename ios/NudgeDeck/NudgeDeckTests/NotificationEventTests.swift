import UserNotifications
import XCTest
@testable import NudgeDeck

final class NotificationEventTests: XCTestCase {
    private func play(id: String, state: PlayState, stacked: Bool = false, rejectedNote: String? = nil) -> Play {
        Play(
            id: id, cardId: "c-\(id)", title: "Card \(id)", body: "", category: "Calls", kind: .action,
            fromId: "u1", toId: "u2", fromName: "Alice", toName: "Bob", state: state,
            stackedOnPlayId: stacked ? "base" : nil, stackedOnTitle: nil,
            counteredPlayId: nil, counteredTitle: nil, delivered: true, deliverAt: 0, playedAt: 0,
            respondedAt: nil, proofType: nil, proofText: nil, proofUrl: nil,
            proofRejectedNote: rejectedNote, stolenCardTitle: nil
        )
    }

    func testOnlyPendingIncomingAndProofsBecomeEvents() {
        let inbox = Inbox(
            incoming: [play(id: "1", state: .pending), play(id: "2", state: .proofSubmitted)],
            toReview: [play(id: "3", state: .proofSubmitted)],
            waitingOnPartner: [play(id: "4", state: .pending)]
        )
        let events = NotificationService.events(in: inbox)
        XCTAssertEqual(events.map(\.title), ["👀 You've been nudged.", "Bob sent proof"])
        XCTAssertEqual(events.map(\.body), ["Your person sent you something.", "A Nudge is waiting for your review."])
        XCTAssertEqual(events.map(\.screen), [.inbox, .inbox])
        XCTAssertEqual(events.map(\.playId), ["1", "3"])
    }

    func testStackedAndRejectedCardsGetDistinctKeysAndTitles() {
        let stacked = NotificationService.events(in: Inbox(incoming: [play(id: "1", state: .pending, stacked: true)], toReview: [], waitingOnPartner: []))
        XCTAssertEqual(stacked.first?.title, "👀 You've been nudged.")
        XCTAssertEqual(stacked.first?.body, "Someone stacked another Nudge on you.")
        XCTAssertEqual(stacked.first?.screen, .inbox)

        let retry = NotificationService.events(in: Inbox(incoming: [play(id: "1", state: .pending, rejectedNote: "Closer!")], toReview: [], waitingOnPartner: []))
        XCTAssertEqual(retry.first?.title, "Alice wants another try")
        XCTAssertEqual(retry.first?.body, "Someone wants your attention.")
        XCTAssertNotEqual(retry.first?.key, stacked.first?.key)
    }

    @MainActor
    func testRouterReadsScreenAndPlayIdFromUserInfo() {
        let router = NotificationRouter.shared
        router.consume()
        router.handle(userInfo: ["screen": "recap", "playId": "p1"])
        XCTAssertEqual(router.destination, .recap)
        XCTAssertEqual(router.playId, "p1")
        router.consume()
        XCTAssertNil(router.destination)
        XCTAssertNil(router.playId)
    }

    @MainActor
    func testRouterDefaultsPlayIdOnlyPayloadToInbox() {
        let router = NotificationRouter.shared
        router.consume()
        router.handle(userInfo: ["playId": "sim"])
        XCTAssertEqual(router.destination, .inbox)
        XCTAssertEqual(router.playId, "sim")
        router.consume()
    }

    func testPrimerPolicyRequiresActivePairedSeasonAndLoadedTimeline() {
        XCTAssertNil(
            NotificationPrimerPolicy.nextMilestone(
                couple: nil,
                timelineLoaded: true,
                hasCompletedActionNudge: false,
                authorizationStatus: .notDetermined,
                handledKeys: []
            )
        )
        XCTAssertNil(
            NotificationPrimerPolicy.nextMilestone(
                couple: PreviewData.waitingCouple,
                timelineLoaded: true,
                hasCompletedActionNudge: false,
                authorizationStatus: .notDetermined,
                handledKeys: []
            )
        )
        XCTAssertNil(
            NotificationPrimerPolicy.nextMilestone(
                couple: PreviewData.endedCouple,
                timelineLoaded: true,
                hasCompletedActionNudge: true,
                authorizationStatus: .notDetermined,
                handledKeys: []
            )
        )
        XCTAssertNil(
            NotificationPrimerPolicy.nextMilestone(
                couple: PreviewData.pairedCouple,
                timelineLoaded: false,
                hasCompletedActionNudge: false,
                authorizationStatus: .notDetermined,
                handledKeys: []
            )
        )
    }

    func testPrimerPolicySkipsWhenAlreadyAuthorized() {
        for status in [UNAuthorizationStatus.authorized, .provisional, .ephemeral] {
            XCTAssertNil(
                NotificationPrimerPolicy.nextMilestone(
                    couple: PreviewData.pairedCouple,
                    timelineLoaded: true,
                    hasCompletedActionNudge: true,
                    authorizationStatus: status,
                    handledKeys: []
                )
            )
        }
    }

    func testPrimerPolicyMilestoneProgressionAndPerSeasonReset() {
        let season1 = PreviewData.pairedCouple
        let season2 = Couple(
            id: "couple_2",
            status: .active,
            inviteCode: "M9P2QR",
            timeframeDays: 30,
            startedAt: season1.startedAt,
            endsAt: season1.endsAt,
            me: season1.me,
            partner: season1.partner
        )

        var handled = Set<String>()
        XCTAssertEqual(
            NotificationPrimerPolicy.nextMilestone(
                couple: season1,
                timelineLoaded: true,
                hasCompletedActionNudge: false,
                authorizationStatus: .notDetermined,
                handledKeys: handled
            ),
            .seasonStarted
        )

        // Decline seasonStarted -> wait until first action Nudge completes.
        handled.formUnion(
            NotificationPrimerPolicy.keysToMarkHandled(
                coupleId: season1.id,
                milestone: .seasonStarted,
                hasCompletedActionNudge: false
            )
        )
        XCTAssertNil(
            NotificationPrimerPolicy.nextMilestone(
                couple: season1,
                timelineLoaded: true,
                hasCompletedActionNudge: false,
                authorizationStatus: .denied,
                handledKeys: handled
            )
        )

        // First action Nudge completes -> prompt at Milestone 2 even if previously denied.
        XCTAssertEqual(
            NotificationPrimerPolicy.nextMilestone(
                couple: season1,
                timelineLoaded: true,
                hasCompletedActionNudge: true,
                authorizationStatus: .denied,
                handledKeys: handled
            ),
            .firstNudgeCompleted
        )

        // Decline Milestone 2 -> silent for rest of season 1.
        handled.formUnion(
            NotificationPrimerPolicy.keysToMarkHandled(
                coupleId: season1.id,
                milestone: .firstNudgeCompleted,
                hasCompletedActionNudge: true
            )
        )
        XCTAssertNil(
            NotificationPrimerPolicy.nextMilestone(
                couple: season1,
                timelineLoaded: true,
                hasCompletedActionNudge: true,
                authorizationStatus: .denied,
                handledKeys: handled
            )
        )

        // New season repeats both milestones.
        XCTAssertEqual(
            NotificationPrimerPolicy.nextMilestone(
                couple: season2,
                timelineLoaded: true,
                hasCompletedActionNudge: false,
                authorizationStatus: .denied,
                handledKeys: handled
            ),
            .seasonStarted
        )
    }

    func testPrimerMidSeasonSignInMarksBothKeysToAvoidDoublePrompt() {
        let keys = NotificationPrimerPolicy.keysToMarkHandled(
            coupleId: "couple_mid",
            milestone: .seasonStarted,
            hasCompletedActionNudge: true
        )
        XCTAssertEqual(Set(keys), ["couple_mid:seasonStarted", "couple_mid:firstNudgeCompleted"])
    }

    @MainActor
    func testCounterDoesNotCountAsCompletedActionNudge() {
        let counterOnly = GameStore(previewCouple: PreviewData.pairedCouple, timeline: [PreviewData.counterPlay])
        XCTAssertFalse(counterOnly.hasCompletedActionNudge)

        let withCompletedAction = GameStore(previewCouple: PreviewData.pairedCouple, timeline: [PreviewData.completed])
        XCTAssertTrue(withCompletedAction.hasCompletedActionNudge)
    }

    @MainActor
    func testMarkPrimerHandledPersistsAcrossReads() throws {
        let suiteName = "NotificationPrimerTests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        NotificationService.shared.markPrimerHandled(
            coupleId: "couple_test",
            milestone: .seasonStarted,
            hasCompletedActionNudge: false,
            defaults: defaults
        )
        XCTAssertEqual(
            NotificationService.shared.handledPrimerKeys(defaults: defaults),
            ["couple_test:seasonStarted"]
        )
    }
}
