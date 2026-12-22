import Foundation

/// Protocol abstraction over `HermesDashboardClient` so `WorkspaceStore` can be deterministically
/// tested against controlled mock gateways for concurrency & failure-injection matrices (HISTORY-1, CREATE-1, queues, 401 refresh).
public protocol DashboardGatewayProtocol: Sendable {
    func login(
        baseURL rawBaseURL: String,
        username: String,
        password: String,
        profile: String,
        proxy: ProxyConfig
    ) async throws -> DashboardLoginResult

    func setAccess(_ access: DashboardAccess, for accountId: String) async
    func clearAccount(_ accountId: String) async

    func listProfiles(accountId: String, baseURL: String, proxy: ProxyConfig) async throws -> [BotProfile]
    func listSessions(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [SessionSummary]
    func getSessionMessagesPage(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        limit: Int,
        offset: Int,
        beforeCursor: String?,
        proxy: ProxyConfig
    ) async throws -> SessionMessagesPage

    func updateSession(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        title: String?,
        pinned: Bool?,
        archived: Bool?,
        proxy: ProxyConfig
    ) async throws

    func rewindSession(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        targetMessageId: Int,
        preserveCompactionHandoff: Bool?,
        proxy: ProxyConfig
    ) async throws -> RewindSessionResult

    func deleteSession(accountId: String, baseURL: String, profile: String, sessionId: String, proxy: ProxyConfig) async throws
    func steerMessage(accountId: String, baseURL: String, profile: String, sessionId: String, text: String, proxy: ProxyConfig) async throws
    func interruptSession(accountId: String, baseURL: String, profile: String, sessionId: String, proxy: ProxyConfig) async throws
    func decideApproval(accountId: String, baseURL: String, profile: String, sessionId: String, approvalId: String, decision: ApprovalDecision, proxy: ProxyConfig) async throws
    func decideClarify(accountId: String, baseURL: String, profile: String, sessionId: String, clarifyId: String, answer: String, proxy: ProxyConfig) async throws
    func streamTurn(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String?,
        text: String,
        attachments: [AttachmentItem],
        proxy: ProxyConfig,
        onEvent: @escaping @Sendable (GatewayStreamEvent) -> Void
    ) async throws

    func fetchChatMedia(
        accountId: String,
        baseURL: String,
        profile: String,
        remotePath: String,
        proxy: ProxyConfig
    ) async throws -> Data

    func getSessionSubagents(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        proxy: ProxyConfig
    ) async throws -> [SubagentView]

    func getBackgroundProcesses(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        proxy: ProxyConfig
    ) async throws -> [BackgroundProcessView]

    func stopBackgroundProcess(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        processId: String,
        proxy: ProxyConfig
    ) async throws

    func syncIntelligentUISkill(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig
    ) async throws -> Bool

    func speakText(
        accountId: String,
        baseURL: String,
        profile: String,
        text: String,
        proxy: ProxyConfig
    ) async throws -> (data: Data, mimeType: String)

    func transcribeAudio(
        accountId: String,
        baseURL: String,
        profile: String,
        wavData: Data,
        mimeType: String,
        proxy: ProxyConfig
    ) async throws -> String

    func openVoiceTranscribeSocket(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig
    ) async throws -> (session: URLSession, wsTask: URLSessionWebSocketTask)
}

public extension DashboardGatewayProtocol {
    func fetchChatMedia(
        accountId: String,
        baseURL: String,
        profile: String,
        remotePath: String,
        proxy: ProxyConfig
    ) async throws -> Data {
        throw HermesError(message: "当前网关不支持媒体拉取", statusCode: 501)
    }

    func getSessionSubagents(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        proxy: ProxyConfig
    ) async throws -> [SubagentView] { [] }

    func getBackgroundProcesses(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        proxy: ProxyConfig
    ) async throws -> [BackgroundProcessView] { [] }

    func stopBackgroundProcess(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        processId: String,
        proxy: ProxyConfig
    ) async throws {}

    func syncIntelligentUISkill(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig
    ) async throws -> Bool { false }

    func speakText(
        accountId: String,
        baseURL: String,
        profile: String,
        text: String,
        proxy: ProxyConfig
    ) async throws -> (data: Data, mimeType: String) {
        throw HermesError(message: "当前网关不支持语音合成", statusCode: 501)
    }

    func transcribeAudio(
        accountId: String,
        baseURL: String,
        profile: String,
        wavData: Data,
        mimeType: String,
        proxy: ProxyConfig
    ) async throws -> String {
        throw HermesError(message: "当前网关不支持语音转写", statusCode: 501)
    }

    func openVoiceTranscribeSocket(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig
    ) async throws -> (session: URLSession, wsTask: URLSessionWebSocketTask) {
        throw HermesError(message: "当前网关不支持实时流式语音转写", statusCode: 501)
    }
}

public protocol APIGatewayProtocol: Sendable {
    func probe(baseURL rawBaseURL: String, apiKey: String?, proxy: ProxyConfig) async throws -> APIProbeResult
    func listSessions(baseURL rawBaseURL: String, apiKey: String?, proxy: ProxyConfig) async throws -> [SessionSummary]
    func stopRun(baseURL rawBaseURL: String, apiKey: String?, runId: String, proxy: ProxyConfig) async
    func decideApproval(baseURL rawBaseURL: String, apiKey: String?, runId: String, approvalId: String, decision: ApprovalDecision, proxy: ProxyConfig) async throws
    func streamChat(
        baseURL rawBaseURL: String,
        apiKey: String?,
        sessionId: String?,
        model: String,
        history: [ChatMessage],
        userText: String,
        attachments: [AttachmentItem],
        proxy: ProxyConfig,
        onEvent: @escaping @Sendable (GatewayStreamEvent) -> Void
    ) async throws
}

extension HermesAPIClient: APIGatewayProtocol {}
