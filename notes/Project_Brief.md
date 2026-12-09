# SpamLog — Project Brief for Claude

## 1. Project Overview

Build **SpamLog**, a personal, adversarial CRM for documenting unsolicited telephone calls, investigating the entities potentially responsible, preserving evidence, identifying factual patterns, and organizing possible next steps.

The working title is SpamLog.

The concept is an inversion of a conventional CRM. Where a sales CRM helps businesses cultivate relationships and pursue revenue opportunities, SpamLog helps a consumer document unwanted commercial contact, investigate the organizations involved, and organize potential recourse.

The adversarial framing is intentional and somewhat humorous. The application itself should be professional, evidence-oriented, and restrained.

**SpamLog is not a legal expert system.** It does not provide legal advice, determine statutory violations, assess liability, calculate damages, or decide whether a claim is litigable.

It is fundamentally five things:

1. An evidence-preservation system.
2. A relational CRM for calls, numbers, people, and organizations.
3. An attribution and investigation workspace.
4. A deterministic pattern detector.
5. An action-oriented workflow manager.

The most important distinction is between **what was recorded, what was observed, what is inferred, and what I independently conclude**.

This is initially a single-user application. Do not implement multi-tenancy, organizational administration, subscription billing, or speculative SaaS capabilities.

## 2. Product Objectives

SpamLog should make four activities straightforward:

**Capture:** When I decide a call is suspicious, open SpamLog, report it, and follow an interactive intake workflow that helps me document the call and preserve any available evidence. Normal calls require no interaction with SpamLog whatsoever.

**Reconcile:** Organize large numbers of calls into suspected responsible entities, while preserving uncertainty and the ability to revise associations.

**Investigate:** Navigate the relationships between calls, telephone numbers, claimed identities, organizations, observations, recordings, and supporting evidence.

**Act:** Identify meaningful factual patterns, explain their supporting information, and suggest concrete organizational or investigative next steps.

A representative scenario:

I receive 50 suspected spam calls in one week and initiate SpamLog intake for each one. Fifteen appear attributable to three recurring companies, nine appear associated with nine separate companies, and 26 remain unidentified.

SpamLog should make this distribution understandable, help reconcile uncertain associations, and surface relevant work without inventing certainty or legal conclusions.

The application's primary question is:

**Given what I have documented, what deserves my attention next, and why?**

## 3. Required Technology

### Android application

- Kotlin
- Jetpack Compose
- Modern Android architecture with lifecycle-aware components
- User-initiated, guided intake after a suspected spam call
- Offline-first intake
- Android file picker and share-sheet integration
- Local structured storage
- Reliable background synchronization
- Clear synchronization and evidence-preservation status

Room and WorkManager are preferred, but the architecture proposal should explain their roles rather than treat them as mandatory without justification.

The Android application is primarily for guided capture, annotation, basic investigation, and reviewing suggested actions.

**SpamLog should not monitor, intercept, classify, or react to ordinary incoming calls.** After a normal call, nothing happens. After a suspected spam call, I deliberately open SpamLog and initiate a report (for example, by tapping **“I got a spam call”**). SpamLog then guides me through the relevant questions and actions, such as entering the displayed number, describing the conversation, or locating and importing a recording. It should ask for available information rather than assume the app already has access to it.

SpamLog does not need to record telephone calls itself. I intend to use a separate recording application.

Do not make automatic call-log access a prerequisite. Investigate Android platform restrictions before proposing optional call-log integration.

### Web application

- TypeScript
- React with TSX
- Vite
- Responsive interface, primarily optimized for desktop investigation

The web application is primarily for reconciliation, relational navigation, investigation management, pattern review, and dossier preparation.

Use Zoho CRM as a reference for useful interaction patterns, information architecture, and record relationships.

Do not reproduce Zoho wholesale.

### Backend

Propose the simplest maintainable architecture that satisfies the requirements.

Initial preferences:

- Strongly typed HTTP API
- PostgreSQL for relational data
- Private storage for recordings and other evidence
- Single-user authentication
- Reliable synchronization between Android and server
- Server-backed web access
- Encrypted, versioned backups
- Straightforward deployment and recovery

Backend language and framework are open to recommendation.

Favor strong typing, explicit state transitions, maintainability, and minimal operational complexity.

Avoid microservices, unnecessary infrastructure, generalized distributed systems, and speculative scaling.

### Architecture authority

Distinguish hard requirements from implementation preferences.

You may challenge preferred technologies when a simpler alternative demonstrably satisfies the requirements.

Explain architectural tradeoffs before implementation.

Do not begin coding until the architecture and milestone plan have been reviewed.

## 4. Core Information Model

SpamLog must distinguish between calls, telephone numbers, entities, evidence, observations, attribution assertions, investigations, and workflow records.

These concepts are related but not interchangeable.

Do not collapse them into a generic record model merely to reduce the number of tables.

Conversely, do not introduce a generalized knowledge graph or highly abstract event-processing framework when ordinary typed relational structures are sufficient.

### 4.1 Calls

A call is an independently identifiable communication event.

It should support:

- Stable unique identifier
- Date and time, including time-zone information
- Displayed caller ID
- Direction and duration, when known
- User-entered notes
- Tags and classifications
- Associated telephone numbers
- Associated evidence
- Structured observations
- Attribution assertions
- Investigation membership
- Chronological activity history

A call must be creatable without a recording, identified caller, or known organization.

Missing information should remain explicitly unknown rather than being represented by misleading default values.

Displayed caller ID is an observation about what the device displayed, not proof of the caller's identity.

### 4.2 Telephone numbers

Telephone numbers are separate records.

Support normalized numbers, original displayed formatting, aliases or labels, and relationships with calls and entities.

Do not assume a telephone number permanently identifies a person or organization.

Numbers may be reassigned, shared, or spoofed.

A number's association with an entity should have a documented basis and should be revisable.

### 4.3 Entities

Entities represent potentially relevant people or organizations.

Examples include:

- Businesses
- Call centers
- Lead generators
- Individual representatives
- Other organizations
- Unidentified or provisional entities

An entity should support names, aliases, contact details, associated numbers, related calls, notes, investigations, and relationships with other entities.

One company may use many numbers. One call center may represent several businesses. One call may involve multiple entities in different roles.

Entities should be mergeable and splittable without silently erasing historical associations or their supporting evidence.

Unknown identity must remain a valid state. Do not force every call into a provisional organization unnecessarily.

### 4.4 Structured observations

An observation records something documented about a call or another investigative event.

Examples:

- Caller stated a particular company name.
- Caller claimed to represent another organization.
- Caller provided a callback number.
- I requested that the caller stop contacting me.
- Caller made a particular statement.
- Caller promised follow-up contact.
- A call was unanswered.
- A recording was unavailable.

Observations should support:

- Observation type
- Human-readable content
- Associated call or investigation
- Source: manual entry, imported metadata, or machine-generated
- Supporting evidence reference, when available
- Timestamp or recording offset, when applicable
- Creation and correction history

Do not require every note to become structured data. Ordinary freeform notes must remain available.

Structured observations exist so important facts can be searched, compared, and used in deterministic pattern detection without attempting to interpret arbitrary prose.

An observation records what was documented. It does not automatically establish that a speaker's statement was true.

### 4.5 Attribution assertions

Attribution is central to SpamLog.

An assertion describes a proposed relationship between records and explains why that relationship is believed to exist.

For example:

- Subject: Call #1042
- Relationship: Caller claimed to represent
- Object: XYZ Insurance
- Basis: Recording #1042 at 01:32
- Source: Manual observation
- Status: Unverified

Assertions should support:

- Subject and object
- Explicit relationship type
- Supporting observations or evidence
- Source and method of attribution
- Confidence or verification status
- Creation time
- Revision or supersession history

The data model must distinguish between:

- A caller claiming to represent a business
- A user suspecting that business is involved
- Independent evidence supporting that relationship
- An association explicitly verified by the user

Avoid false precision. An understandable categorical status may be more appropriate than an arbitrary numerical confidence score.

Assertions may conflict. The system should preserve contradictory information until it is reconciled, rather than silently choosing a winner.

Machine-generated similarity suggestions must never be treated as verified attribution.

Keep the initial assertion model typed and narrowly scoped. Do not build an unrestricted ontology editor.

### 4.6 Evidence

Evidence is a first-class data type.

Evidence records must be distinguishable from the stored files containing their bytes.

Each imported recording should be copied into SpamLog-managed storage while preserving its original bytes.

Record:

- Stable evidence identifier
- Original filename and available metadata
- Import timestamp
- SHA-256 hash
- Source and provenance information
- Associated calls or investigations
- Storage and verification status
- Administrative and custody events

Separate the underlying stored object from its evidence record and relationships.

Identical file contents should not require redundant physical storage, but deduplication must not erase distinct import histories or legitimate record associations.

Original evidence must never be silently overwritten or modified.

Transcripts, annotations, excerpts, and corrections must remain separate from original evidence.

A hash establishes consistency with the bytes received at ingestion. It does not independently establish authenticity, original creation time, or lawful acquisition.

### 4.7 Investigations

An investigation groups relevant calls, entities, evidence, assertions, observations, correspondence, and tasks.

It may concern one entity, several potentially related entities, or a group of unidentified calls.

Investigations should support lifecycle states such as active, inactive, archived, and reopened.

An investigation is an organizational container, not a finding of liability.

### 4.8 Tasks and recommendations

Tasks are user-managed work items.

Recommendations are system-generated suggestions supported by identified records.

They must remain separate concepts.

A user may create a task without a recommendation. A recommendation may be dismissed without creating a task.

Both should preserve relevant history.

## 5. Intake Workflow

The Android application must make documenting a suspected spam call fast enough to use consistently.

**Intake is always user-initiated.** SpamLog should not automatically open, prompt, or create records when calls end. I do not interact with SpamLog after ordinary calls. When I suspect spam, I open the app, indicate that I received a spam call, and follow a guided workflow. The app should tell me what information or evidence to gather next, based on what I actually have available.

Supported initial intake paths within that workflow:

1. Start a new suspected-spam report and answer short guided questions.
2. Import a recording through the Android system file picker when prompted.
3. Share a recording into SpamLog from another application, associating it with a new or existing report.
4. Complete a report without a recording.

Optional future intake:

- Call-log integration where technically and operationally appropriate
- Bulk metadata import
- Other recording-app integrations

### Typical suspected-spam workflow

1. I receive a call and suspect it was spam.
2. I open SpamLog and tap **“I got a spam call”** (or equivalent).
3. SpamLog creates a draft report and asks only the questions needed to document what happened, such as when it occurred, what number appeared, who the caller claimed to be, and what was said.
4. SpamLog asks whether I have a recording or other supporting material. If so, it guides me to find and import it from my separate recording app or device storage. If not, I can proceed without it.
5. SpamLog preserves imported evidence locally, hashes it, and links it to the report.
6. SpamLog may prompt me for relevant structured observations, such as whether I requested no further calls, without assuming those events occurred.
7. I may associate the call with a known entity, create a provisional association, or leave it unresolved.
8. I finish intake; synchronization proceeds when connectivity permits.
9. Server-side preservation and backup status become visible as verified.
10. Relevant timelines, groupings, and recommendations update.

The flow should be adaptive, not a rigid questionnaire. Provide clear skip, unknown, save-draft, and resume options. It should not demand a recording, identification, or completed investigation before allowing me to finish.

**A normal call results in no SpamLog activity whatsoever.**

### Manual intake

The guided report must support creating a call record with a timestamp, displayed number if available, and optional notes.

A missing recording should not make the call invalid.

### Bulk intake

Provide a practical path for processing many documented suspected-spam calls without individually navigating through numerous full record-detail screens.

Bulk reconciliation should support selecting multiple calls, associating them with an entity, and reversing incorrect associations.

Bulk operations must preserve the provenance and history of individual records.

## 6. Evidence Preservation and Synchronization

Evidence protection is a primary requirement.

### Preservation states

The application must distinguish at least:

1. Imported and verified locally
2. Awaiting upload
3. Uploading
4. Server received and hash-verified
5. Preserved in primary server storage
6. Independently backed up

Failure states must be visible and actionable.

Never indicate that evidence is backed up merely because an upload request succeeded.

### Preservation behavior

- Preserve original bytes.
- Verify hashes after transfer.
- Handle interrupted uploads.
- Make retries idempotent.
- Detect duplicate content.
- Handle storage exhaustion and partial imports.
- Do not silently delete server evidence when a local file disappears.
- Preserve relevant custody and administrative events.
- Provide periodic integrity verification.
- Maintain encrypted, versioned backups.
- Test restoration.

Evidence deletion, if supported, must be explicit and must not occur through ordinary synchronization side effects.

### Synchronization semantics

Do not implement generalized bidirectional synchronization without first defining which records require it.

Prefer a simple model:

- Android supports offline creation and local changes.
- The server becomes authoritative after successful synchronization.
- The web application works against server data.
- Mutable metadata uses explicit revision or conflict handling.
- Evidence originals are not subject to ordinary overwrite semantics.

Specify:

- Stable client-generated identifiers
- Idempotent operations
- Revision handling
- Conflict detection
- Retry behavior
- Failure recovery
- Offline deletion behavior
- Visible pending and failed operations

Never silently resolve a meaningful conflict by discarding user-entered information.

Do not introduce CRDTs or distributed event infrastructure without a demonstrated need.

## 7. CRM and Investigation Interface

Use Zoho CRM as inspiration for useful relational workflows.

### Entity profiles

Opening an entity should show:

- Associated calls
- Telephone numbers
- Known aliases
- Claimed representatives
- Related organizations
- Recordings and evidence
- Attribution assertions
- Investigations
- Notes and observations
- Activity history

### Record navigation

From a call, I should be able to navigate directly to its recording, observations, suspected entities, supporting assertions, related calls, and investigations.

### Timelines

Provide chronological views of calls, evidence imports, observations, attribution changes, correspondence, and completed tasks.

Distinguish the time an event allegedly occurred from the time it was entered into SpamLog.

### Reconciliation

Unidentified calls should be easy to review, group, split, and reassign.

The interface should distinguish:

- Unattributed calls
- Tentatively attributed calls
- User-verified associations
- Conflicting attributions

The 50-call example is an explicit acceptance scenario.

SpamLog should show how many calls consolidate into each entity, how many remain unresolved, and which associations require review.

### Search and filtering

Support useful searches across numbers, names, aliases, notes, dates, and entity relationships.

Prioritize practical saved filters over a generalized custom-query builder.

## 8. Pattern Detection

Pattern detection is central to SpamLog.

It should identify factual or organizational patterns in the current records and explain their supporting information.

It must not make legal findings.

### Initial supported patterns

- Repeated calls associated with an entity
- Multiple numbers associated with an entity
- Calls following a user-documented request not to call again
- Repeated claimed company names
- Calls sharing selected structured observations
- Unattributed calls sharing known characteristics
- Missing recordings or incomplete evidence
- Failed or incomplete preservation
- Investigations with unresolved associations
- Investigations not reviewed recently
- New records potentially relevant to an existing investigation

Use deterministic rules initially.

Do not require AI transcription, semantic embeddings, or language-model inference for the first release.

### Observation versus inference

The application must distinguish:

**Recorded observation:** Three calls are currently associated with Company X.

**Qualified inference:** Two tentative associations may indicate the same responsible organization.

**Legal judgment:** Company X committed an actionable violation.

SpamLog may compute the first, suggest the second with uncertainty, and must not independently make the third.

The system must not convert tentative associations into established facts through repetition.

### Example recommendation

**Company X — Repeated contact cluster**

Three calls are currently associated with Company X.

Two associations are user-verified; one is tentative.

Two calls occurred after a documented request not to call again.

Supporting records: Calls A, B, and C; Observation D.

All three recordings are preserved in server storage.

Suggested action: Review the tentative attribution and consider preparing an evidence dossier or correspondence draft for personal review.

This is an organizational recommendation, not a finding of misconduct.

### Rule configuration

Workflow thresholds may be configurable.

For example, I may request a review reminder when three calls are associated with one entity.

Such thresholds are user preferences, not statutory thresholds or legal standards.

Do not implement a statutory rules engine.

## 9. Recommendation Lifecycle

Recommendations must be explainable and revisable.

Each recommendation should identify:

- The detected pattern
- The rule or criteria responsible
- Supporting record identifiers
- Relevant uncertainty
- Suggested administrative action
- Creation time
- Current validity
- User decision and history

Support acceptance, dismissal, deferral, and completion where appropriate.

Distinguish the user's decision from the recommendation's continuing factual support.

For example:

A recommendation based on three associated calls may become unsupported when one call is reassigned to another entity.

The original recommendation and the user's prior decision must remain historically visible.

The application should mark it as superseded or no longer supported, rather than silently deleting or rewriting it.

Recommendations should reevaluate when their underlying records change.

Favor a simple deterministic evaluation mechanism over an elaborate event-driven rule engine.

## 10. Action Center

The Action Center is the primary decision-support dashboard.

It should answer:

**What deserves attention next, based on the records currently available?**

Potential items include:

- Evidence at risk of loss
- Failed uploads
- Newly identified call clusters
- Tentative entity associations
- Unreviewed calls
- Missing supporting information
- User-entered deadlines
- Investigations requiring review
- Dossiers awaiting review

Distinguish operational urgency from investigative importance.

A recording that exists only on a phone may deserve urgent attention because of preservation risk.

A possible association between two calls may be interesting but not urgent.

Prioritization should be explainable and should not imply legal significance.

Avoid generating repetitive recommendations for substantially identical conditions.

The user must retain control over consequential actions.

SpamLog must not autonomously contact businesses, submit complaints, send demands, or initiate litigation.

## 11. Dashboard and Analytics

Provide operational metrics that help explain the state of the user's records.

Examples:

- Calls documented as suspected spam this week
- Calls with recordings
- Calls successfully backed up
- Unattributed calls
- Tentatively attributed calls
- Calls grouped by entity
- Distinct suspected entities
- Repeat entities
- Open investigations
- Pending tasks
- Evidence requiring attention
- Attribution coverage over time

A company with 15 associated calls should be clearly distinguishable from 15 companies with one call each.

Metrics must reflect uncertainty. SpamLog has no basis to count all calls received by the phone unless the user explicitly supplies that information; analytics should describe documented calls, not silently imply comprehensive call history.

Do not present tentative entity counts as independently confirmed business identities.

Do not estimate damages, settlements, or claim values.

## 12. Evidence Dossiers

SpamLog should export portable evidence packages for a selected entity or investigation.

A dossier should support:

- Chronological call index
- Relevant entities and relationships
- Attribution status and supporting assertions
- Original recordings
- SHA-256 hashes
- Structured observations
- Notes and annotations
- Supporting documents
- Relevant activity and correction history
- Unresolved or disputed associations

Separate original evidence, user-entered observations, machine-generated suggestions, and later interpretations.

Exports should be understandable without SpamLog.

Use a documented, versioned export structure and a machine-readable manifest.

Provide a review step before final export.

Do not automatically distribute dossiers.

A dossier is an organizational evidence package, not a legal filing or declaration of authenticity.

## 13. Security and Privacy

Produce a concise threat model before selecting the final security architecture.

Consider:

- Phone loss or theft
- Unauthorized access to the server
- Accidental deletion
- Server or storage failure
- Corrupted evidence
- Compromised credentials
- Lost encryption keys
- Inadvertent disclosure through exports
- Sensitive information concerning third parties

Requirements include:

- Authentication suitable for a single user
- Encryption in transit and at rest
- Restricted evidence storage
- Encrypted backups
- Documented backup-key recovery
- Tested restoration
- Integrity verification
- Explicit retention and deletion behavior
- No unnecessary external sharing

Do not describe data as literally undeletable.

Prefer practical durability, independent backups, and documented recovery procedures.

Recording legality varies by jurisdiction. SpamLog should not presume that every imported recording was lawfully obtained.

Do not build a jurisdiction-specific legal compliance engine into the initial application.

## 14. UX Direction

The interface should feel like a lean professional CRM with an adversarial purpose.

Borrow useful Zoho conventions:

- Record-detail pages
- Related-record panels
- Activity timelines
- Searchable tables
- Saved filters
- Compact status indicators
- Dashboard widgets
- Quick creation
- Contextual tasks
- Bulk record operations

Do not implement generic CRM functionality merely because Zoho has it.

Exclude marketing campaigns, sales forecasting, email marketing, support ticketing, sales territories, team permissions, and elaborate customization engines.

### Android priorities

- A prominent **“I got a spam call”** starting action
- Guided, adaptive intake after the user chooses to report a call
- No automatic reaction to normal calls
- Minimal required fields and clear next-step prompts
- Easy instructions for locating and importing existing recordings
- Clear evidence status
- Easy notes and observations
- Optional attribution
- Save-and-resume support
- Useful Action Center
- Reliable offline behavior

### Desktop priorities

- Information density
- Relational navigation
- Bulk reconciliation
- Attribution review
- Investigation timelines
- Pattern explanations
- Evidence exports

Adversarial humor may appear in branding and interface terminology, but must not undermine the credibility of records or exported evidence.

## 15. Implementation Strategy

Build incrementally, but validate the entire product concept early.

Distinguish between a synthetic-data prototype and a preservation-qualified application suitable for real recordings.

Do not use irreplaceable evidence to test unfinished preservation systems.

### Milestone 0 — Architecture and workflow validation

Before production implementation:

- Define the core relational model.
- Specify attribution assertions and structured observations.
- Define synchronization ownership and conflict handling.
- Choose the backend and deployment approach.
- Define evidence preservation states.
- Identify Android integration limitations.
- Produce a threat model.
- Design the user-initiated, guided Android intake flow.
- Design the desktop reconciliation flow.
- Define acceptance criteria.

Use a small synthetic dataset to validate the relationships and proposed workflows.

Deliver an architecture proposal for review before proceeding.

### Milestone 1 — Functional vertical slice

Build a minimal end-to-end prototype using synthetic records.

It must demonstrate:

1. Opening SpamLog after a simulated suspected spam call and starting a report.
2. Following guided questions to create a call without needing a recording.
3. Optionally locating and attaching an example recording when prompted.
4. Recording structured observations.
5. Associating calls with an entity.
6. Expressing tentative and verified attribution.
7. Detecting a simple repeated-contact pattern.
8. Displaying an explainable recommendation and navigating to its supporting records.
9. Doing nothing at all when no report is initiated after an ordinary call.

The goal is to validate the investigative workflow, not claim production-grade evidence preservation.

### Milestone 2 — Reliable intake and preservation

Make the system suitable for actual personal use.

Implement:

- User-initiated guided Android intake
- Recording import through guided file selection or sharing
- Manual call creation
- Offline intake
- Hashing and local preservation
- Reliable server upload
- Explicit synchronization states
- Retry and duplicate handling
- Primary server storage verification
- Independent backups
- Restore testing
- Minimal production web access

Acceptance must include surviving loss of the original recording source and loss of the phone after successful server preservation and backup.

### Milestone 3 — CRM and reconciliation

Implement:

- Full entity profiles
- Telephone-number relationships
- Attribution review
- Merge and split operations
- Search and saved filters
- Related-record navigation
- Bulk reconciliation
- Investigation management

Demonstrate importing 50 documented suspected-spam calls and organizing them into recurring entities, single-call entities, and unresolved records.

Demonstrate revising incorrect attribution without losing historical evidence.

### Milestone 4 — Action Center

Implement:

- Deterministic pattern detection
- Explainable recommendations
- Recommendation lifecycle
- User-managed tasks
- Prioritization
- Reevaluation after record changes
- Recommendation history

Demonstrate that changing attribution updates current recommendations while preserving historical decisions.

### Milestone 5 — Dossiers and reporting

Implement:

- Evidence-package export
- Versioned manifests
- Chronological reports
- Integrity verification tools
- Operational analytics
- Export review

### Optional future enhancements

Consider only after the core workflows are useful:

- Transcription
- Recording timestamp annotations
- Similarity detection
- AI-assisted entity reconciliation
- AI-assisted organization of notes
- Optional call-log integration, without changing the default user-initiated workflow
- Bulk imports from external sources

Any future AI-generated content must remain identifiable as machine-generated and must not silently become a verified observation or attribution.

## 16. Engineering Principles

Favor:

- Explicit types
- Simple relational structures
- Understandable state transitions
- Deterministic behavior
- Testable business logic
- Narrow, stable API boundaries
- Minimal dependencies
- Incremental delivery
- Recoverable operations
- Clear provenance

Avoid:

- Speculative abstractions
- Generic workflow engines
- General-purpose knowledge graphs
- Unnecessary microservices
- Premature scaling
- Silent conflict resolution
- Unexplained confidence scores
- AI features without concrete benefit
- Legal reasoning automation
- Complex infrastructure without demonstrated need

Do not mistake technical sophistication for product value.

A small system that reliably captures, attributes, reconciles, and preserves calls is preferable to a sophisticated platform whose core workflow is cumbersome.

## 17. Required Response Before Implementation

Do not begin implementing the entire application.

First produce an architecture proposal addressing:

1. **Requirements critique:** Identify ambiguities, contradictions, missing decisions, and unnecessary complexity in this brief.
2. **System architecture:** Recommend the simplest viable Android, web, backend, database, and evidence-storage arrangement.
3. **Data model:** Define the initial entities, relationships, constraints, and important state transitions.
4. **Attribution model:** Explain how observations, assertions, confidence, verification, and corrections will work.
5. **Synchronization:** Explain offline operation, record authority, idempotency, conflict resolution, and failure recovery.
6. **Evidence integrity:** Explain preservation, hashing, deduplication, backups, verification, and restoration.
7. **Android feasibility:** Identify relevant restrictions on importing recordings, accessing call metadata, and running background work.
8. **Pattern engine:** Propose a deterministic, explainable design without building a legal reasoning system.
9. **UX architecture:** Propose the user-initiated guided Android intake and desktop navigation and workflows, drawing selectively from Zoho CRM.
10. **Milestone plan:** Define deliverables, dependencies, and measurable acceptance criteria.
11. **Scope reductions:** Identify what should be deferred, simplified, or removed.
12. **Open decisions:** Present only decisions that materially affect the architecture or initial implementation.

Where multiple approaches are viable, recommend one and explain why.

Challenge requirements when necessary rather than treating every proposed feature as equally important.

Do not ask me to make low-level technical decisions that can be resolved through sound engineering judgment.

Do not begin implementation until I approve the architecture.

## 18. Success Criteria

SpamLog succeeds when I can:

- Ignore ordinary calls without SpamLog doing anything.
- Open SpamLog after a suspected spam call, say **“I got a spam call,”** and follow its guidance.
- Document a call without a recording or known caller identity.
- Find and import available evidence when the app prompts me.
- Preserve an unwanted call with minimal effort.
- Distinguish original evidence from observations and interpretations.
- Organize many calls into suspected responsible entities.
- Understand exactly why an attribution exists.
- Revise mistaken associations without losing history.
- Discover meaningful factual patterns.
- Understand the evidence supporting each suggestion.
- Identify what deserves attention next.
- Prepare portable, credible evidence packages.
- Independently decide whether and how to pursue further action.

**The guiding principle: SpamLog should organize what I know, preserve why I believe it, expose what remains uncertain, and help me decide what to do next—without pretending to make legal judgments for me.**
