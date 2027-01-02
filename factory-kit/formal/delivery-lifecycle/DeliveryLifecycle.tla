------------------------- MODULE DeliveryLifecycle -------------------------
EXTENDS Naturals

CONSTANTS Lanes, Providers, MaxRestarts, Mutation
VARIABLE d
Seats == {"ddd","security","engineering","outcome"}
Scopes == {"routine-xs", "sensitive-xs", "upgraded-xs", "standard", "destructive"}
ProtectedXS == d.scope \in {"sensitive-xs", "upgraded-xs"}
Enabled == IF (d.scope = "routine-xs" /\ (d.lane # "full-delivery" \/ Mutation = "TrustFullXS")) \/ (Mutation = "SkipProtectedXS" /\ ProtectedXS)
           THEN {"ddd","outcome"} ELSE Seats
Receipts(h) == [seat \in Seats |-> h]
Stages == {"ticket", "design", "planned", "build", "mechanical", "council", "council-repair", "model-list",
           "verify", "final-repair", "final-review", "security", "await-pr", "draft-pr", "blocked"}

Init ==
  \E lane \in Lanes, scope \in Scopes, builder \in {"anthropic","openai"}, outside \in BOOLEAN :
    \* Risk needs an outside reviewer. Size and lane alone do not.
    /\ (scope \in {"sensitive-xs","destructive"} => outside) /\ (scope = "routine-xs" => ~outside)
    /\ d = [stage |-> "ticket", builder |-> builder, lane |-> lane, outside |-> outside,
         alone |-> FALSE, objection |-> 0,
         material |-> FALSE, authority |-> "none", publisher |-> "none", security |-> FALSE, valid |-> FALSE, approved |-> FALSE,
         fast |-> FALSE, mechanical |-> 0, council |-> 0, final |-> 0,
         scope |-> scope, required |-> (scope # "routine-xs" \/ lane = "full-delivery"), verifier |-> "none", reviewed |-> FALSE,
         design |-> 1, approval |-> 0, designRead |-> 0, sqlApproval |-> 0, added |-> 0, addApproval |-> 0, head |-> 1, checked |-> 0,
         snapshot |-> 0, receipts |-> Receipts(0), pushed |-> 0,
         checks |-> FALSE, matches |-> FALSE, restarts |-> 0, authorized |-> 0, synced |-> FALSE]

Move(next) == d' = [d EXCEPT !.stage = next]
Stop == Move("blocked")

Validate ==
  /\ d.stage = "ticket"
  /\ \E valid \in BOOLEAN :
       d' = [d EXCEPT !.valid = valid,
             !.stage = IF valid \/ Mutation = "AcceptInvalidTicket"
                       THEN "design"
                       ELSE "blocked"]

Revise ==
  /\ d.stage = "design" /\ d.lane \notin {"design-only","full-delivery"} /\ d.design = 1
  /\ d' = [d EXCEPT !.design = 2]

Design ==
  /\ d.stage = "design"
  /\ IF d.lane = "design-only"
        THEN Move(IF Mutation = "ImplementPlan" THEN "build" ELSE "planned")
        ELSE (Stop \/ \E supplied \in {1,2}, material \in BOOLEAN :
          /\ (d.lane # "full-delivery" \/ ~material \/ Mutation = "PromptFullDelivery")
          /\ supplied = d.design \/ Mutation = "ReplayApproval"
          /\ d' = [d EXCEPT !.approval = supplied, !.approved = (Mutation # "BuildWithoutApproval"), !.authorized = d.restarts,
                    !.material = material,
                    !.authority = IF (d.lane = "guided" \/ material \/ (d.design = 2 /\ Mutation # "AutoAcceptRevision")) /\ Mutation # "AutoAcceptMaterial"
                                  THEN "owner" ELSE "factory",
                    !.stage = "build"])

Fast ==
  /\ d.stage = "build"
  /\ \E pass \in BOOLEAN :
       d' = [d EXCEPT !.fast = pass, !.snapshot = d.head,
             !.stage = IF pass \/ Mutation = "BypassFastChecks" THEN "council" ELSE "mechanical"]

Mechanical ==
  /\ d.stage = "mechanical"
  /\ (Stop \/ (/\ d.mechanical = 0 \/ Mutation = "RetryWithoutLimit"
               /\ d' = [d EXCEPT !.mechanical = @ + 1, !.stage = "build"]))

\* Reviewers are asked in turn. The builder's own model comes last, in a new session,
\* and never on a change that needs an outside reviewer. alone means nobody else could review.
MayReview(provider, alone) ==
  CASE provider = "none" -> ~d.required \/ Mutation = "SkipMissingReview"
    [] provider = d.builder -> /\ alone \/ Mutation = "BuilderReviewsFirst"
                               /\ ~d.outside \/ Mutation = "AllowSelfReview"
    [] OTHER -> ~alone

\* Each enabled seat receives the same detached snapshot. The verifier may be a stand-in.
Review(next) ==
  \E provider \in Providers \cup {"none"}, alone \in BOOLEAN :
    /\ (d.lane # "full-delivery" \/ d.scope # "destructive")
    /\ MayReview(provider, alone)
    /\ \E stale \in Seats :
        d' = [d EXCEPT !.verifier = provider, !.reviewed = TRUE, !.alone = alone,
              !.designRead = IF Mutation = "OmitDesign" THEN 0 ELSE d.approval,
              !.sqlApproval = IF d.scope # "destructive" \/ Mutation = "SkipSQLApproval" THEN 0 ELSE d.head,
              !.receipts = [seat \in Seats |-> IF seat \notin Enabled THEN 0
                                             ELSE IF Mutation = "ReuseStaleSeat" /\ seat = stale
                                             THEN d.snapshot ELSE d.head],
              !.stage = next]

Council ==
  /\ d.stage = "council"
  /\ (Stop \/ Review("verify")
      \* A change request leads to a repair. Nobody else is asked to overrule it.
      \/ d' = [d EXCEPT !.objection = d.head,
                !.stage = IF Mutation = "ReplaceCritic" THEN "council" ELSE "council-repair"]
      \/ (Mutation = "LaunchMovedReview" /\ d' = [d EXCEPT !.snapshot = 2, !.stage = "council"]))

CouncilRepair ==
  /\ d.stage = "council-repair"
  /\ (Stop
      \/ \E adds \in BOOLEAN :
           d' = [d EXCEPT !.council = @ + 1, !.head = @ + 1, !.added = IF adds THEN d.head + 1 ELSE 0,
                     !.stage = IF adds /\ Mutation # "RunUnapprovedChecks" THEN "model-list" ELSE "verify"]
      \/ (Mutation = "OverrunRounds" /\ d' = [d EXCEPT !.council = @ + 1]))

\* The repair added faults to an approved model. The owner decides on that commit before any
\* check uses them. Full Delivery stops instead.
ModelList ==
  /\ d.stage = "model-list"
  /\ (Stop
      \/ (/\ d.lane # "full-delivery" \/ Mutation = "PromptForAddedChecks"
          /\ d' = [d EXCEPT !.addApproval = d.head, !.stage = "verify"]))

Verify ==
  /\ d.stage = "verify"
  /\ (Stop
      \/ d' = [d EXCEPT !.checks = (Mutation # "PublishWithoutChecks"), !.checked = d.head,
                !.stage = IF d.reviewed THEN "security" ELSE "final-review"]
      \/ (/\ d.final = 0 \/ Mutation = "UnlimitedFinalRepair"
          /\ d' = [d EXCEPT !.final = @ + 1, !.reviewed = FALSE, !.checks = FALSE,
                    !.verifier = "none", !.stage = "final-repair"]))

\* Another ticket merged a change to the same files. Merging the base makes a new commit,
\* so every earlier review stops counting. This happens at most once, before final checks.
Refresh ==
  /\ d.stage = "verify" /\ ~d.synced /\ d.final = 0
  /\ d' = IF Mutation = "KeepReviewAfterMerge"
           THEN [d EXCEPT !.synced = TRUE, !.head = @ + 1]
           ELSE [d EXCEPT !.synced = TRUE, !.head = @ + 1, !.reviewed = FALSE, !.verifier = "none"]

FinalRepair ==
  /\ d.stage = "final-repair"
  /\ (Stop \/ d' = [d EXCEPT !.head = @ + 1, !.stage = "verify"])

FinalReview ==
  /\ d.stage = "final-review"
  /\ (Stop \/ Review("security"))

Security ==
  /\ d.stage = "security"
  /\ (Stop \/ d' = [d EXCEPT !.security = (Mutation # "SkipSecurityRecheck"), !.stage = "await-pr"])

\* The branch may advance after verification. Publication names the checked object.
Publication ==
  /\ d.stage = "await-pr"
  /\ \E same \in BOOLEAN, branch \in {d.checked,d.checked+1} :
       d' = [d EXCEPT !.matches = same,
             !.publisher = IF d.lane = "full-delivery" \/ Mutation = "AutoPublishDelegated"
                           THEN "factory" ELSE "owner",
             !.pushed = IF Mutation = "PushByBranch" THEN branch ELSE d.checked,
             !.stage = IF same \/ Mutation = "AcceptStaleHead" THEN "draft-pr" ELSE "blocked"]

\* A stopped, unpublished Full Delivery ticket may start again from the design step.
\* It keeps the branch and nothing else: every authorization, check and receipt is new.
\* Restarts in other modes are separate runs that begin with an owner decision.
Restart ==
  /\ d.stage = "blocked" /\ d.lane = "full-delivery" /\ d.valid /\ d.approved /\ d.pushed = 0
  /\ (d.restarts < MaxRestarts \/ Mutation = "UnlimitedRestarts")
  /\ d' = IF Mutation = "RestartKeepsApproval"
           THEN [d EXCEPT !.restarts = @ + 1, !.stage = "build"]
           ELSE [d EXCEPT !.restarts = @ + 1, !.stage = "design",
                 !.material = FALSE, !.authority = "none", !.approved = FALSE, !.approval = 0,
                 !.fast = FALSE, !.mechanical = 0, !.council = 0, !.final = 0,
                 !.security = FALSE, !.verifier = "none", !.reviewed = FALSE, !.designRead = 0,
                 !.added = 0, !.addApproval = 0, !.checked = 0, !.snapshot = 0, !.receipts = Receipts(0), !.alone = FALSE, !.objection = 0,
                 !.checks = FALSE, !.matches = FALSE, !.synced = FALSE]

Next == Validate \/ Revise \/ Design \/ Fast \/ Mechanical \/ Council \/ CouncilRepair \/ ModelList
        \/ Verify \/ Refresh \/ FinalRepair \/ FinalReview \/ Security \/ Publication \/ Restart
        \/ (d.stage \in {"draft-pr","blocked","planned"} /\ UNCHANGED d)
Spec == Init /\ [][Next]_d

TypeOK ==
  /\ d.stage \in Stages
  /\ d.receipts \in [Seats -> Nat]
  /\ {d.design,d.approval,d.head,d.checked,d.snapshot,d.pushed,d.objection,
      d.added,d.addApproval} \subseteq Nat
  /\ d.lane \in Lanes /\ d.scope \in Scopes
  /\ d.verifier \in Providers \cup {"none"}
  /\ {d.valid,d.security,d.approved,d.fast,d.required,d.reviewed,d.checks,d.matches,
      d.outside,d.alone,d.synced} \subseteq BOOLEAN
  /\ {d.mechanical,d.council,d.final,d.restarts,d.authorized} \subseteq Nat

ReviewUsesDesign == d.reviewed => d.designRead = d.design
FullCouncilRequired == (d.lane = "full-delivery" /\ d.reviewed) =>
  \A seat \in Seats : d.receipts[seat] = d.head
DestructiveChangeApproved == (d.scope = "destructive" /\ d.reviewed) => d.sqlApproval = d.head
AddedChecksApproved == (d.checks /\ d.added # 0) => d.addApproval = d.added
ValidTicketBeforeWork == d.stage \notin {"ticket","blocked"} => d.valid
NoReviewSkipped == (d.reviewed /\ d.required) => d.verifier # "none"
OutsideReviewRespected == (d.reviewed /\ d.outside) => d.verifier # d.builder
BuilderReviewsLast == (d.reviewed /\ d.verifier = d.builder) => d.alone
ChangeRequestStands == d.reviewed => d.objection # d.head
DesignGateRespected == (d.lane # "design-only" /\ d.stage \notin {"ticket","design","blocked"}) => d.approved
UnattendedFullDelivery == d.lane = "full-delivery" =>
  (d.authority # "owner" /\ d.design = 1 /\ d.sqlApproval = 0 /\ d.addApproval = 0)
RevisionRequiresOwner == (d.approved /\ d.design = 2) => d.authority = "owner"
MaterialRequiresOwner == (d.approved /\ (d.material \/ d.lane = "guided")) => d.authority = "owner"
PlanOnlyNeverBuilds == d.lane = "design-only" => d.stage \in {"ticket","blocked","design","planned"}
PublicationOptIn == d.publisher = "factory" => d.lane = "full-delivery"
BoundedConvergence == d.council <= 1
DraftPrRequiresFullVerification == d.stage = "draft-pr" => (d.checks /\ d.reviewed)
MechanicalBeforeCouncil == d.stage = "council" => d.fast
AtMostOneMechanicalRepair == d.mechanical <= 1
SecurityResolved == d.stage = "draft-pr" => d.security
ApprovalMatchesDesign == d.approved => d.approval = d.design
ReviewStartsOnPinnedHead == d.stage = "council" => d.snapshot = d.head
AllSeatsOnVerifiedHead == d.stage \in {"await-pr","draft-pr"} =>
  \A seat \in Enabled : d.receipts[seat] = d.checked
ProtectedXSReviewed == (d.reviewed /\ ProtectedXS /\ d.stage \in {"security","await-pr","draft-pr"}) =>
  \A seat \in {"security","engineering"} : d.receipts[seat] = d.checked
PushUsesVerifiedHead == d.pushed # 0 => d.pushed = d.checked
VerifiedPRHead == d.stage = "draft-pr" => d.matches
AtMostOneFinalRepair == d.final <= 1
BoundedRestarts == d.restarts <= MaxRestarts
RestartIsReauthorized == d.approved => d.authorized = d.restarts
=============================================================================
