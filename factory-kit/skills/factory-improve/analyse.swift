import Foundation
import FoundationModels

@Generable
enum Detector: String {
    case asyncTests = "async-tests"
    case identityTests = "identity-tests"
    case contractTests = "contract-tests"
    case missingTestName = "missing-test-name"
    case missingFormal = "missing-formal"
    case missingCount = "missing-count"
    case missingInvariants = "missing-invariants"
    case formalTimeout = "formal-timeout"
    case testDelay = "test-delay"
    case lintBypass = "lint-bypass"
    case uncheckedCrash = "unchecked-crash"
}

@Generable
struct Proposal {
    @Guide(description: "Exact detector ID from input. Prefer recurring objective failures with real supporting evidence.")
    var detector: Detector
    @Guide(description: "Omit this field unless both conditions must hold together.")
    var also: Detector?
}

@Generable
struct Selection {
    @Guide(description: "Choose up to five distinct high value checks. Never invent IDs.")
    var rules: [Proposal]
}

let prompt = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
let session = LanguageModelSession(instructions: "Design deterministic quality checks from aggregate factory statistics. Return only supported combinations.")
let result = try await session.respond(to: prompt, generating: Selection.self, options: GenerationOptions(samplingMode: .greedy))
let rules = result.content.rules.prefix(5).map { ["detector": $0.detector.rawValue, "also": $0.also?.rawValue ?? ""] }
print(String(decoding: try JSONEncoder().encode(["rules": rules]), as: UTF8.self))
